# Devpost text and video plan

## Tagline
The AI agent that works itself out of a job.

## Inspiration
Companies pay AI to think through the same task thousands of times. The thousandth invoice from the same supplier costs as much as the first. We wanted an agent that learns a job well enough to hand it over to ordinary code, and knows when to take it back.

## What it does
AI agents read supplier invoices, then write and test code that does it without them. If a supplier changes its format, the code notices, stops itself, and the agents learn the new one. Fraud, tampering and hidden instructions are held for a person.

## How we built it
Four agents (Reader, Checker, Builder, Breaker) work around an event-sourced engine in Node.js. Generated code runs in a WebAssembly sandbox. Every answer has to pass guards that involve no AI.

## Challenges
Our own benchmark caught two mistakes the tests had missed. Hotpath trusted the bank account on a supplier's first invoice, and it accepted a description that had been cut short. Both are fixed and tested. Then the first run with a real model held four good invoices: it misread US dates, and the Checker quoted a subtotal that was not on the page. Now code settles dates and every objection needs proof. On 60 new invoices with Gemini, no wrong payment was approved and no good invoice was held.

## What we learned
Checking what a program did *not* read is as useful as checking what it did. It catches swapped columns, which arithmetic cannot.

## What's next
Scanned documents, and other repeated jobs with checkable answers, such as purchase orders and delivery notes.

---

# Video, about 2 minutes 30 seconds

| Time | On screen | Say |
|---|---|---|
| 0:00 | Top of the page | "Companies pay AI to solve the same problem thousands of times. This agent solves it, then writes code to replace itself." |
| 0:15 | Press **Watch the one-minute demo** | Let the captions lead. Point out the dots turning from blue to orange. |
| 0:30 | Kessler changes its layout | "Nobody told Hotpath. The code noticed, stopped itself and called the AI back." |
| 0:52 | The AI is cut off | "The AI is down, and invoices still go through." |
| 1:12 | Click a program (v2) | "This is the code it wrote, and the tests it had to survive." |
| 1:30 | **Edit an invoice yourself**, change a label, send | "Change anything you like. If the code cannot prove its answer, it does not guess." |
| 1:52 | **Swap two columns** | "Quantity and price are swapped, so the sums still work. It is caught anyway." |
| 2:10 | README results | "With a real model: 60 new invoices, no wrong payments, no good invoice held." If you mention the 2,000-invoice numbers, say they are simulated. |
