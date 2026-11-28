import { operations } from "./operations";

/** OpenAPI 3.1 document generated from the operation definitions. */
export function buildOpenApi(serverUrl: string, version: string, repoUrl: string) {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const op of operations) {
    const entry: Record<string, unknown> = {
      operationId: op.name,
      summary: op.title,
      description: op.description + (op.destructive ? " (spends funds)" : ""),
      security: [{ bearer: [] }],
      responses: {
        "200": { description: "Success", content: { "application/json": { schema: { type: "object" } } } },
        "400": { $ref: "#/components/responses/Error" },
        "401": { $ref: "#/components/responses/Error" },
        "422": { $ref: "#/components/responses/Error" },
        "429": { $ref: "#/components/responses/Error" },
        "502": { $ref: "#/components/responses/Error" },
      },
    };
    if (op.method === "GET") {
      entry.parameters = Object.entries(op.input.properties).map(([name, p]) => ({
        name,
        in: "query",
        required: op.input.required?.includes(name) ?? false,
        description: p.description,
        schema: { type: p.type, enum: p.enum, minimum: p.minimum, maximum: p.maximum, default: p.default },
      }));
    } else {
      entry.requestBody = { required: true, content: { "application/json": { schema: op.input } } };
    }
    paths[op.path] = { [op.method.toLowerCase()]: entry };
  }

  return {
    openapi: "3.1.0",
    info: {
      title: "muse-solana-gateway",
      version,
      description: `Trading gateway for an AI agent operating a small Solana wallet. Agent guide: ${repoUrl}/blob/main/skills/solana-memecoin-trader/SKILL.md`,
    },
    servers: [{ url: serverUrl }],
    components: {
      securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
      responses: {
        Error: {
          description: "Error",
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  error: {
                    type: "object",
                    properties: { code: { type: "string" }, message: { type: "string" }, details: {} },
                  },
                },
              },
            },
          },
        },
      },
    },
    paths,
  };
}
