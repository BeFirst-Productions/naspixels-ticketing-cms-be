// Ticket files (docs/SCAFFOLD.md §7): the browser PUTs straight to a presigned URL, then the API confirms the object.
// R2 when R2_BUCKET is set. Otherwise, in development only, a folder on disk behind URLs this API signs itself,
// so the browser runs the same presign → PUT → confirm flow without cloud keys.
import { createHmac, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { FastifyInstance } from "fastify";

export type Storage = {
  // 5 min, and only for a file of exactly this type and size
  putUrl(key: string, mime: string, size: number): Promise<string>;
  getUrl(key: string): Promise<string>; // 10 min
  head(key: string): Promise<{ size: number; mime: string } | null>;
  remove(key: string): Promise<void>;
  // the local folder serves its own signed URLs
  routes?: (app: FastifyInstance) => void;
};

export const MAX_BYTES = 10 * 1024 * 1024;
export const EXT: Record<string, string> = {
  "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/heic": "heic", "image/heif": "heif", "application/pdf": "pdf",
};
const MIME_OF = Object.fromEntries(Object.entries(EXT).map(([m, e]) => [e, m]));

export function storage(env: NodeJS.ProcessEnv, opts: { appUrl: string; secret: string; dir: string }): Storage {
  if (env.R2_BUCKET) return r2(env);
  if (env.NODE_ENV === "production") throw new Error("Set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY and R2_BUCKET.");
  return local(opts);
}

function r2(env: NodeJS.ProcessEnv): Storage {
  const s3 = new S3Client({
    region: "auto",
    endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: env.R2_ACCESS_KEY_ID!, secretAccessKey: env.R2_SECRET_ACCESS_KEY! },
    // newer SDKs add checksum parameters that a browser PUT to R2 can't satisfy
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
  const Bucket = env.R2_BUCKET!;
  return {
    // R2 doesn't check either header unless the signature covers it
    putUrl: (Key, ContentType, ContentLength) => getSignedUrl(s3, new PutObjectCommand({ Bucket, Key, ContentType, ContentLength }), {
      expiresIn: 300, signableHeaders: new Set(["content-type", "content-length"]),
    }),
    getUrl: (Key) => getSignedUrl(s3, new GetObjectCommand({ Bucket, Key }), { expiresIn: 600 }),
    head: async (Key) => {
      try {
        const h = await s3.send(new HeadObjectCommand({ Bucket, Key }));
        return { size: h.ContentLength ?? 0, mime: h.ContentType ?? "" };
      } catch (err) {
        if ((err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) return null;
        throw err;
      }
    },
    remove: async (Key) => { await s3.send(new DeleteObjectCommand({ Bucket, Key })); },
  };
}

function local({ appUrl, secret, dir }: { appUrl: string; secret: string; dir: string }): Storage {
  // `file` is "type size" for uploads, as R2's signature covers both; empty for downloads
  const sign = (method: string, key: string, file: string, exp: number) =>
    createHmac("sha256", secret).update(`${method}\n${key}\n${file}\n${exp}`).digest("base64url");
  const url = (method: string, key: string, file: string, seconds: number) => {
    const exp = Math.floor(Date.now() / 1000) + seconds;
    return `${appUrl}/api/dev-files/${key}?exp=${exp}&sig=${sign(method, key, file, exp)}`;
  };
  const valid = (method: string, key: string, file: string, q: { exp?: string; sig?: string }) => {
    const exp = Number(q.exp);
    if (!q.sig || !(exp > Date.now() / 1000) || key.includes("..")) return false;
    const want = Buffer.from(sign(method, key, file, exp));
    const got = Buffer.from(q.sig);
    return want.length === got.length && timingSafeEqual(want, got);
  };
  const file = (key: string) => join(dir, key);
  const mimeOf = (key: string) => MIME_OF[key.split(".").pop() ?? ""] ?? "application/octet-stream";

  return {
    putUrl: async (key, mime, size) => url("PUT", key, `${mime} ${size}`, 300),
    getUrl: async (key) => url("GET", key, "", 600),
    head: async (key) => {
      const s = await stat(file(key)).catch(() => null);
      return s ? { size: s.size, mime: mimeOf(key) } : null;
    },
    remove: async (key) => rm(file(key), { force: true }),
    routes: (app) => app.register(async (r) => {
      // raw bodies, up to the size limit plus a little, only inside this plugin
      r.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: MAX_BYTES + 1024 }, (_req, body, done) => done(null, body));
      r.put<{ Params: { "*": string }; Querystring: { exp?: string; sig?: string } }>("/dev-files/*", async (req, reply) => {
        const key = req.params["*"];
        // the upload must be the type and size the API agreed to
        const got = `${req.headers["content-type"] ?? ""} ${(req.body as Buffer | undefined)?.length ?? 0}`;
        if (!valid("PUT", key, got, req.query)) return reply.code(403).send({ error: "BAD_SIGNATURE" });
        await mkdir(dirname(file(key)), { recursive: true });
        await writeFile(file(key), req.body as Buffer);
        return reply.code(200).send();
      });
      r.get<{ Params: { "*": string }; Querystring: { exp?: string; sig?: string } }>("/dev-files/*", async (req, reply) => {
        const key = req.params["*"];
        if (!valid("GET", key, "", req.query)) return reply.code(403).send({ error: "BAD_SIGNATURE" });
        const body = await readFile(file(key)).catch(() => null);
        if (!body) return reply.code(404).send({ error: "NOT_FOUND" });
        return reply.type(mimeOf(key)).header("cache-control", "private, max-age=600").send(body);
      });
    }),
  };
}
