import { createModels } from "@earendil-works/pi-ai";
import {
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { z } from "zod";
import { runPrivateLocalService } from "../../src/private-local-service-listener.js";
import { serviceDirectory } from "../../src/private-local-service-discovery.js";
import { openPrivateLocalRuntimeHost } from "../../dist/private-local-runtime-host.js";

const [directory, gate, restarted] = z
  .tuple([z.string(), z.url(), z.literal("restarted").optional()])
  .parse(process.argv.slice(2));
const faux = fauxProvider({
  provider: "reload-fixture",
  models: [{ id: "reload-model", name: "Reload" }],
});
const pathCode =
  'return await env.computers.local.exec({command: \'printf "%s" "$PATH"\'});';
const remoteCode = 'return await env.fungiMcp.execute({code: "reload probe"});';
const tool = (code: string) =>
  fauxAssistantMessage(fauxToolCall("execute", { code }), {
    stopReason: "toolUse",
  });
const afterRestart = [
  tool(remoteCode),
  fauxAssistantMessage("fourth complete"),
];
const fromStart = [
  async () => {
    await fetch(gate);
    return tool(pathCode);
  },
  fauxAssistantMessage("first complete"),
  tool(pathCode),
  tool(remoteCode),
  fauxAssistantMessage("second complete"),
  tool(pathCode),
  tool(remoteCode),
  fauxAssistantMessage("third complete"),
];
faux.setResponses(restarted === undefined ? fromStart : afterRestart);
const models = createModels();
models.setProvider(faux.provider);
await runPrivateLocalService(await serviceDirectory(directory), (options) =>
  openPrivateLocalRuntimeHost(
    {
      ...options,
      providerId: "reload-fixture",
      modelId: "reload-model",
    },
    models,
  ),
);
