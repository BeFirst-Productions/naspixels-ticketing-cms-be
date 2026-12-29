// The API on Vercel; locally `pnpm dev` runs src/server.ts instead. Vercel's compiler leaves `.ts` import paths as they are
// and can't run @nas/db's .ts source, so `vercel-build` bundles this file into app.mjs, which its Fastify preset picks
// (a root app.* that imports "fastify" comes first) and serves the http.Server it sees listen().
import "fastify";
import { appFromEnv } from "./src/env.ts";

const app = await appFromEnv();
await app.ready();
// Vercel captures the server here and never lets listen() finish, so nothing may wait on it
app.server.listen();
