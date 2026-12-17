import type { ScopedThreadRef } from "@t3tools/contracts";
import {
  VoiceCallController,
  type VoiceCallPlatform,
  type VoiceRpc,
} from "@t3tools/client-runtime/voice";

export function createVoiceControllerRegistry(createPlatform: () => VoiceCallPlatform) {
  // Hook consumers share the app registry but create distinct RPC wrappers.
  const controllers = new Map<string, VoiceCallController>();
  return (target: ScopedThreadRef, rpc: VoiceRpc): VoiceCallController => {
    const key = `${target.environmentId}:${target.threadId}`;
    let controller = controllers.get(key);
    if (!controller) {
      controller = new VoiceCallController(rpc, createPlatform());
      controllers.set(key, controller);
    }
    return controller;
  };
}
