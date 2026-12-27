import { createProductionModelRegistry } from "../production-model-registry";
import { normalizeModelSettings } from "../../../model/config/model-settings";
import { createNativeContinuity } from "../../../model/providers/native-continuation";
import type { ChatResponse, ChatVendorAdapter, VendorConfig } from "../../../model/providers/types";

/** Serializer fixture only: a real profile lease and a parsed/SSE provider result, never a hand-made origin.
 * Main+SQLite proof of the owner/writer and the restored path lives in main-default-memory.test.ts. */
export function nativeFixture(adapter:ChatVendorAdapter,config:VendorConfig,response:ChatResponse) {
  const profile={...config,id:"continuity-test",contextWindowTokens:128000,explicitTransport:adapter.transport};
  const settings=normalizeModelSettings({...profile,contextWindowVersion:2,modelProfiles:[profile],defaultModelProfileId:profile.id});
  const registry=createProductionModelRegistry({settings:()=>settings}), binding=registry.bind(settings.modelProfiles![0].id);
  const port=createNativeContinuity(adapter,(row,digest)=>binding.signContinuation!(["fixture-account","fixture-session","fixture-lineage",row,digest]));
  port.received(response);
  const message=port.append(response.assistantMessage,"fixture-run:assistant:r1");
  if (!message.continuationOrigin) throw Error("Missing native fixture origin");
  return {message,options:{authorizeContinuation:port.authorize}};
}
