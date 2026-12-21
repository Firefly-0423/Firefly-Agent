import {getAdapterForConfig} from "./index";
import {prepareModelCall} from "./prepared-model-call";
import type {ChatMessage,VendorConfig} from "./types";
export function p24FixtureWire(messages:ChatMessage[]):{messages:{role:string;content:string}[]}{
 const cfg:VendorConfig={provider:"openrouter",explicitTransport:"openai",baseUrl:"https://fixture.invalid/v1",model:"fixture",apiKey:"fixture"};
 const adapter=getAdapterForConfig(cfg);
 return JSON.parse(prepareModelCall(adapter,{model:cfg.model,messages},cfg,{providerId:adapter.id,model:cfg.model,transport:adapter.transport,framingVersion:"p24-entry-fixture"},{persistDiagnostics:false}).serializedBody);
}
