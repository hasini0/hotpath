// Runs generated code inside QuickJS compiled to WebAssembly. The code gets one string in and
// one JSON value out. There is no network, filesystem, clock-watching or access to this process,
// and it is stopped if it uses too much time, memory or stack.
import { getQuickJS } from "quickjs-emscripten";

const LIMITS = { ms: 150, memory: 16 * 1024 * 1024, stack: 512 * 1024, source: 24_000, output: 64_000 };
const quickjs = await getQuickJS();

export class SandboxError extends Error {}

export function runProgram(source, text) {
  if (source.length > LIMITS.source) throw new SandboxError("the program is too long");
  const runtime = quickjs.newRuntime();
  runtime.setMemoryLimit(LIMITS.memory);
  runtime.setMaxStackSize(LIMITS.stack);
  const deadline = performance.now() + LIMITS.ms;
  runtime.setInterruptHandler(() => performance.now() > deadline);
  const vm = runtime.newContext();
  try {
    const input = vm.newString(text);
    vm.setProp(vm.global, "__text", input);
    input.dispose();
    const result = vm.evalCode(`${source}\n;JSON.stringify(extract(__text))`, "program.js");
    if (result.error) {
      const err = vm.dump(result.error);
      result.error.dispose();
      const message = err?.message ?? String(err);
      throw new SandboxError(message === "interrupted" ? "the program ran too long and was stopped" : message);
    }
    const out = vm.dump(result.value);
    result.value.dispose();
    if (typeof out !== "string" || out.length > LIMITS.output) throw new SandboxError("the program returned no usable result");
    return JSON.parse(out);
  } finally {
    vm.dispose();
    runtime.dispose();
  }
}
