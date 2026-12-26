import { appFromEnv } from "./env.ts";

const app = await appFromEnv();
await app.listen({ host: "127.0.0.1", port: Number(process.env.PORT ?? 4000) });

const clean = () => app.cleanup().then(
  (r) => (r.failed ? app.log.error(r, "daily clean-up: some files could not be removed") : app.log.info(r, "daily clean-up")),
  (err) => app.log.error(err, "daily clean-up failed"),
);
void clean();
setInterval(clean, 864e5).unref();

// a deploy or restart: finish the requests under way and the notifications and emails they caused, for at most 10 s
let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  setTimeout(() => { app.log.error("shutdown took over 10 s, stopping anyway"); process.exit(1); }, 10_000).unref();
  await app.close();
  await app.notify.settle();
  process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
