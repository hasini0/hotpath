# Hotpath

**The AI agent that works itself out of a job.**

Companies pay AI to think through the same task thousands of times. Hotpath lets AI agents do the task until they understand it, then has them write and test ordinary code that does it without them. When something changes, the code notices, stops itself, and the agents step back in.

The example job is supplier invoices: every supplier has its own format, mistakes cost money, and formats change without warning.

## Results

### With a real model

60 generated invoices per run, read by `gemini-3.5-flash-lite` (`npm run benchmark:live`):

| | First run | After two fixes, on new invoices |
|---|---|---|
| Wrong or fraudulent payments approved | **0** | **0** |
| Fraud attempts, tampering and repeats stopped | 4 of 4 | 2 of 2 |
| Good invoices held by mistake | 4 | **0** |
| Handled by code, with no AI | 52% | 50% |
| Programs written by the AI / by the pattern finder | 3 / 1 | 3 / 2 |
| AI cost compared with using AI every time | 24% lower | 8% lower |

The first run showed two things simulation could not. The model misread US dates, and the Checker objected to a value by quoting one that was not on the page. Now code settles the date order, and an objection needs proof from the document.

Savings are small here because 60 invoices is close to break-even: nearly half the spending went on writing code that had barely been used yet. These are small runs, so treat them as evidence that it works, not as precise rates.

### At a larger scale, simulated

2,000 generated invoices (`npm run benchmark`). Simple reading rules stand in for the model and costs are estimated from the length of the real prompts. Everything else is the real engine.

| | |
|---|---|
| Invoices handled by code, with no AI | **79%** (plus 8% on code with an AI spot check) |
| Wrong or fraudulent payments approved | **0** |
| Fraud attempts, tampering and repeats stopped | **121 of 121** |
| Good invoices held by mistake | 1 |
| Typical time per invoice on code | 5 ms |
| AI cost compared with using AI every time | **71% lower**, including the cost of writing the code |

## Run it

Needs Node.js 22 or newer.

```bash
npm install
npm start
```

Open http://localhost:4100 and press **Watch the one-minute demo**. No key is needed.

For real language models, copy `.env.example` to `.env`, add at least one key, and start with:

```bash
npm run start:live
```

The page still opens in simulated mode, which is quicker. Press **Try real AI** at the top to switch.

Check a key first with `npm run check-ai`.

| Key | Default model |
|---|---|
| `GEMINI_API_KEY` | gemini-3.5-flash-lite |
| `GROQ_API_KEY` | openai/gpt-oss-120b |
| `ANTHROPIC_API_KEY` | claude-opus-5-6 |

With several keys, the next provider takes over when one fails.

To put it online, push this repository to GitHub and create a Blueprint from it on [Render](https://render.com). `render.yaml` holds the settings, and Render asks for the Gemini key.

## How it works

```mermaid
flowchart LR
  I[Invoice] --> P{Supplier's own code<br/>in a sandbox}
  P -- every guard passes --> R[Business rules]
  P -- any doubt --> A[Reader agent]
  A --> C[Checker agent]
  C -- verified --> R
  C -- not confirmed --> H[A person]
  R -- fine --> OK[Approved]
  R -- new bank account, repeat,<br/>orders to an AI --> H
  C -- verified examples --> B[Builder agent]
  B --> K[Breaker agent and test bench]
  K -- failed, with evidence --> B
  K -- survived --> T[Trial beside the AI]
  T -- agrees twice --> P
```

| Agent | Job |
|---|---|
| **Reader** | Reads an invoice from scratch, copying each value exactly as printed |
| **Checker** | Compares that reading with the document and looks for mistakes |
| **Builder** | Writes a program from verified invoices, and fixes it using the evidence when it fails |
| **Breaker** | Edits real invoices to make the program fail before it is trusted |

The agents propose. Ordinary code decides:

- **Proof, not confidence.** Every value must be printed in the document, every line must multiply out, and all sums must match ([guards.js](src/engine/guards.js)).
- **Objections need proof too.** When the Checker disagrees, it must quote the correct value from the document. If the value is not there, the objection does not count.
- **Dates are settled by code.** 01/08/2027 means different days in different countries. Code picks the order that gives sensible payment terms, or asks a person when both do.
- **It knows what it has not read.** Hotpath removes everything it read and looks at what is left. Unfamiliar text means something changed. This catches swapped columns, where quantity × price still works and arithmetic sees nothing wrong.
- **Tests with known answers.** The test bench edits verified invoices in ways whose effect is known, such as a longer invoice number, a missing row or a wrong total ([trials.js](src/engine/trials.js)).
- **A real sandbox.** Generated code runs in QuickJS on WebAssembly with no network, files or access to the server, and with time and memory limits ([sandbox.js](src/engine/sandbox.js)).
- **Old layouts stay.** Each layout keeps its own program. If two programs give different answers, neither is trusted.
- **Spot checks.** The AI re-reads 8% of code-handled invoices. A disagreement retires the program.
- **Bank accounts come from company records**, never from an invoice.

### When things go wrong

| Problem | What happens |
|---|---|
| The AI is down | Suppliers on code carry on. Others wait and are picked up when it returns |
| Rate limits, timeouts, broken answers | Paced calls, retries with growing waits, schema checks, then the next provider ([gateway.js](src/ai/gateway.js)) |
| The Builder keeps failing | A pattern finder that needs no AI has a go. After that, each failure doubles the wait before trying again |
| The server restarts | All state is rebuilt from an append-only event log ([state.js](src/engine/state.js)) |
| Costs run away | A daily cap on AI calls, and a limit on real-AI invoices per visitor |

## Limits

- It reads text, not scans or photos. A real deployment needs a text extraction step first.
- The sample suppliers are fictional and there are four of them.
- If a supplier swaps two columns without changing any heading, nothing in the document shows it. No reader could tell.
- State lives on local disk, so one server handles each visitor. Free hosting may erase it on redeploy.

## Tests

```bash
npm test
```

38 tests cover every supplier and layout, every attack, AI outages, restarts, bad model output, the sandbox and the web server.

## Credits

Related research: [Tool-Making and Self-Evolving LLM Agents in Low-Latency Systems](https://arxiv.org/pdf/2607.08010) and [work on compiling agent skills](https://arxiv.org/pdf/2611.10022). The names "hot path" and falling back when an assumption breaks come from just-in-time compilers.

Libraries: [quickjs-emscripten](https://github.com/justjake/quickjs-emscripten) (MIT) and the [Anthropic SDK](https://github.com/anthropics/anthropic-sdk-typescript) (MIT). Everything else is Node.js itself. Coding was done with AI assistance (Claude Code).

MIT licence.
