import { installRuntimeGuardrail } from "./guardrail";
import { connectParentPortRuntime, type ParentPortLike } from "./runtime";

// Defense-in-depth guardrail: active by default before any plugin module is loaded;
// runtime.ts releases it only when activate receives native: true. Not an OS sandbox.
const guardrail = installRuntimeGuardrail();
const parentPort = (process as unknown as { parentPort?: ParentPortLike }).parentPort;
if (parentPort) {
  void connectParentPortRuntime(parentPort, { fallbackMain: process.argv[2], guardrail });
} else {
  guardrail.dispose();
}
