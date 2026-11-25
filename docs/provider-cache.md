# Provider prompt caching

The completion and next-edit builders (#9 and #10) can use
`partitionPrompt(stablePrefix, liveSuffix)` to pass two separately labeled
strings to the provider. Keep identical instructions in the existing
`instructions` field. Put repeatable context in `stablePrefix`, and put
current cursor data, changing history, and the current edit request in
`liveSuffix`. Build both strings from the current snapshot on every request.
The builder owns section labels and delimiters, and preserves the context
budget and task-specific instructions.

GPT-6 Luna uses the GPT-5.6-and-later breakpoint rules. Implicit mode places a
breakpoint at the end of the latest eligible message. With a single message
whose suffix changes on each request, use an explicit breakpoint to give
the provider a boundary it can reuse.

The #7 transport follow-up owns the wire mapping. It can accept the
`PromptPartition` alongside the existing plain-string input and serialize
nonempty stable context as an `input_text` part with
`prompt_cache_breakpoint: { mode: "explicit" }`. Put the live part after it
and use `prompt_cache_options: { mode: "explicit" }` to target cache writes
at the stable boundary. Preserve the existing input role and instructions.
An empty stable prefix can use the plain-string foreground path. The
documented minimum cacheable prefix is 1,024 visible input tokens. Defer
eligibility to the service.

Send one foreground request and use its current result. Changing prefixes,
small prompts, eviction, and reconnects require no extension cache state.
This module supplies the builder contract and usage classification. The
provider mapping and invocation by the request builders are integration
dependencies.

## Measurement

For each trial, count actual Responses HTTP requests at the provider transport
boundary. Measure foreground elapsed time separately from request count. Take
input, cached input, and output token counts from the parsed provider usage.
`observePromptCache(usage)` classifies positive cached counts as hits, zero as
a miss, and missing or invalid counts as unknown. Calculate hit rate among
responses with a known count and report the unknown count separately. Exclude
prompt text, source paths, cache keys, credentials, and response text from
diagnostics.

To compare layouts, use an authorized credential and a representative fixture
with repeated context and changing cursor or history across foreground
requests. Hold model, service tier, context budget, and output limit fixed.
Report request counts, input and output usage, cached token counts, elapsed
times, and whether the same edits remain valid. Include a changed-prefix
control and report the observed cache counts. The local tests verify input
assembly and interpretation of provider counts. Live hit rate, cost, latency,
and suggestion quality remain unmeasured.

- [OpenAI prompt caching guide](https://developers.openai.com/api/docs/guides/prompt-caching)
- [Responses API](https://developers.openai.com/api/reference/resources/responses/methods/create)
