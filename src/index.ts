import { createApp } from "./app";
import { createClients } from "./clients";
import { type Env, loadConfig } from "./config";
import { LEDGER_NAME } from "./ledger";
import { getSigner } from "./signer";

export { Ledger } from "./ledger";

const app = createApp((env: Env) => {
  const config = loadConfig(env);
  return {
    config,
    clients: createClients(config),
    ledger: env.LEDGER.get(env.LEDGER.idFromName(LEDGER_NAME)),
    walletAddress: async () => (await getSigner(env)).address,
  };
});

export default app satisfies ExportedHandler<Env>;
