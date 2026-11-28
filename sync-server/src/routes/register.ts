import type { FastifyInstance } from "fastify";
import type { Db } from "../db";
import type { RateLimiter } from "../rate-limit";
import { hashApiKey, userIdFromApiKey } from "../auth";

interface RegisterBody {
  api_key?: string;
}

const MIN_API_KEY_LENGTH = 32;

const registerPlugin = async (
  app: FastifyInstance,
  opts: { db: Db; registerLimiter: RateLimiter },
): Promise<void> => {
  app.post<{ Body: RegisterBody }>(
    "/sync/register",
    async (req, reply) => {
      if (!opts.registerLimiter.take(req.ip)) {
        return reply
          .code(429)
          .header("Retry-After", "60")
          .send({ error: "rate limited" });
      }

      const apiKey = req.body?.api_key;
      if (
        typeof apiKey !== "string" ||
        apiKey.length < MIN_API_KEY_LENGTH
      ) {
        return reply.code(400).send({
          error: `api_key must be at least ${MIN_API_KEY_LENGTH} characters`,
        });
      }

      const userId = userIdFromApiKey(apiKey);
      const existing = opts.db
        .prepare("SELECT 1 FROM users WHERE user_id = ?")
        .get(userId);

      // Only new registrations pay bcrypt; an existing key is answered
      // without rehashing. The response is uniform either way so the
      // endpoint is not an oracle for "is this key registered?".
      if (!existing) {
        const hash = await hashApiKey(apiKey);
        // OR IGNORE closes the check-then-insert race between two
        // concurrent registrations of the same key.
        opts.db
          .prepare(
            "INSERT OR IGNORE INTO users (user_id, api_key_hash, created_at) VALUES (?, ?, ?)",
          )
          .run(userId, hash, Math.floor(Date.now() / 1000));
      }

      return reply.code(201).send({ ok: true });
    },
  );
};

export default registerPlugin;
