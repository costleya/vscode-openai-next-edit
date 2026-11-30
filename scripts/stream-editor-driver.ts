import * as fs from "node:fs";
import * as path from "node:path";

const [workspace, port] = process.argv.slice(2);
if (!workspace || !port) throw new Error("Expected disposable workspace and loopback port");
function trace(event: string, detail: object = {}): void {
  fs.appendFileSync(
    path.join(workspace!, "stream-events.jsonl"),
    JSON.stringify({ at: Date.now(), event, ...detail }) + "\n",
  );
}
const delay = () => new Promise((resolve) => setTimeout(resolve, 100));
const deadline = Date.now() + 60_000;
let socket: WebSocket | undefined;
while (!socket && Date.now() < deadline) {
  try {
    const targets = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as Array<{
      type: string;
      url: string;
      webSocketDebuggerUrl?: string;
    }>;
    const target = targets.find((item) => item.type === "page" && item.url.includes("workbench"));
    if (target?.webSocketDebuggerUrl) {
      socket = new WebSocket(target.webSocketDebuggerUrl);
      await new Promise<void>((resolve, reject) => {
        socket!.addEventListener("open", () => resolve(), { once: true });
        socket!.addEventListener("error", () => reject(new Error("CDP connection failed")), {
          once: true,
        });
      });
    }
  } catch {
    socket = undefined;
  }
  if (!socket) await delay();
}
if (!socket) throw new Error("Timed out connecting to isolated editor renderer");
let id = 0;
const pending = new Map<number, (value: any) => void>();
socket.addEventListener("message", (event) => {
  const message = JSON.parse(String(event.data));
  const resolve = pending.get(message.id);
  if (resolve) {
    pending.delete(message.id);
    resolve(message);
  }
});
function command(method: string, params: object): Promise<any> {
  const next = ++id;
  return new Promise((resolve) => {
    pending.set(next, resolve);
    socket!.send(JSON.stringify({ id: next, method, params }));
  });
}
await command("Page.bringToFront", {});
async function key(key: string, code: string, windowsVirtualKeyCode: number) {
  for (const type of ["keyDown", "keyUp"]) {
    const result = await command("Input.dispatchKeyEvent", {
      type,
      key,
      code,
      windowsVirtualKeyCode,
    });
    if (result.error) throw new Error(JSON.stringify(result.error));
  }
}
for (const [name, text] of [
  ["first", "total + 1"],
  ["second", "total + 2"],
  ["dismiss", "total + 3"],
]) {
  let ready = false;
  while (Date.now() < deadline) {
    const stagePath = path.join(workspace, "visual-stage.json");
    if (fs.existsSync(stagePath) && JSON.parse(fs.readFileSync(stagePath, "utf8")).name === name) {
      const result = await command("Runtime.evaluate", {
        expression: `Array.from(document.querySelectorAll('.view-line')).some(line => {
          const parts = [line.textContent || ''];
          for (const element of [line, ...line.querySelectorAll('*')]) {
            parts.push(getComputedStyle(element, '::before').content, getComputedStyle(element, '::after').content);
          }
          return parts.join(' ').replace(/\\s+/g, ' ').includes(${JSON.stringify(text)});
        })`,
        returnByValue: true,
      });
      if (result.result?.result?.value === true) {
        ready = true;
        break;
      }
    }
    await delay();
  }
  if (!ready) throw new Error(`Timed out waiting for visible ${name} preview`);
  trace("driver-preview", { name });
  if (name === "dismiss") {
    await key("Escape", "Escape", 27);
    trace("driver-escape");
    if (process.env.NEXT_EDIT_ESCAPE_RACE !== "1") {
      while (!fs.existsSync(path.join(workspace, "socket-closed")) && Date.now() < deadline)
        await delay();
      if (!fs.existsSync(path.join(workspace, "socket-closed")))
        throw new Error("Timed out waiting for dismissal to close socket");
    }
  }
  await key("Tab", "Tab", 9);
  trace("driver-key", { name });
  if (name === "dismiss") fs.writeFileSync(path.join(workspace, "continue-dismiss"), "done");
}
socket.close();
