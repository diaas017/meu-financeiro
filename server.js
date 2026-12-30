import express from "express";
import pg from "pg";
import { createRemoteJWKSet, jwtVerify, decodeJwt } from "jose";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const { Pool } = pg;
const app = express();
const port = Number(process.env.PORT || 3000);
const authBaseUrl = process.env.NEON_AUTH_BASE_URL;
const jwksUrl = process.env.NEON_AUTH_JWKS_URL;
const databaseUrl = process.env.DATABASE_URL;

if (!authBaseUrl || !jwksUrl || !databaseUrl) {
  console.error("Configure NEON_AUTH_BASE_URL, NEON_AUTH_JWKS_URL e DATABASE_URL.");
  process.exit(1);
}

const pool = new Pool({
  connectionString: databaseUrl,
  ssl: { rejectUnauthorized: false }
});
const JWKS = createRemoteJWKSet(new URL(jwksUrl));

app.use(express.json({ limit: "1mb" }));

async function requireUser(req, res, next) {
  try {
    const header = req.headers.authorization || "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!token) return res.status(401).json({ error: "Faça login para continuar." });

    const { payload } = await jwtVerify(token, JWKS, { issuer: new URL(authBaseUrl).origin });
    if (!payload.sub || typeof payload.sub !== "string") {
      return res.status(401).json({ error: "Sessão inválida." });
    }

    req.userId = payload.sub;
    next();
  } catch (error) {
    const header = req.headers.authorization || "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    let tokenInfo = {};
    try {
      const claims = decodeJwt(token);
      tokenInfo = {
        issuerRecebido: claims.iss || null,
        issuerEsperado: authBaseUrl,
        expiracao: claims.exp || null,
        audiencia: claims.aud || null,
        claimComErro: error.claim || null,
        motivo: error.reason || null
      };
    } catch {}
    console.error("Falha ao validar sessão:", error.code || error.name, error.message, tokenInfo);
    return res.status(401).json({
      error: "Sessão inválida ou expirada.",
      detail: error.code || error.name || "AUTH_ERROR",
      claim: error.claim || null,
      diagnostic: {
        issuerRecebido: tokenInfo.issuerRecebido || null,
        issuerEsperado: tokenInfo.issuerEsperado || null
      }
    });
  }
}

app.get("/health", (_req, res) => res.json({ status: "ok" }));

app.get("/api/data", requireUser, async (req, res) => {
  try {
    const result = await pool.query(
      "SELECT data, updated_at FROM public.user_financial_data WHERE user_id = $1",
      [req.userId]
    );
    if (!result.rowCount) return res.json({ data: null, updatedAt: null });
    return res.json({
      data: result.rows[0].data,
      updatedAt: result.rows[0].updated_at
    });
  } catch (error) {
    console.error("Erro ao carregar dados:", error);
    return res.status(500).json({ error: "Não foi possível carregar seus dados." });
  }
});

app.delete("/api/account", requireUser, async (req, res) => {
  const apiKey = process.env.NEON_API_KEY;
  const projectId = "shy-grass-01628337";
  const branchId = "br-wispy-recipe-b6uvqv9j";

  if (!apiKey) {
    return res.status(503).json({ error: "A exclusão de conta não está configurada no servidor." });
  }

  try {
    const deleteAuthUser = await fetch(
      `https://console.neon.tech/api/v2/projects/${projectId}/branches/${branchId}/auth/users/${encodeURIComponent(req.userId)}`,
      {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: "application/json"
        }
      }
    );

    if (!deleteAuthUser.ok && deleteAuthUser.status !== 204) {
      const details = await deleteAuthUser.text();
      console.error("Neon API não conseguiu excluir o usuário:", deleteAuthUser.status, details);
      return res.status(502).json({ error: "Não foi possível excluir a conta de acesso. Nenhum dado financeiro foi apagado." });
    }

    await pool.query("DELETE FROM public.user_financial_data WHERE user_id = $1", [req.userId]);
    return res.json({ ok: true });
  } catch (error) {
    console.error("Erro ao excluir conta e dados:", error);
    return res.status(500).json({ error: "Não foi possível concluir a exclusão da conta." });
  }
});

app.delete("/api/data", requireUser, async (req, res) => {
  try {
    await pool.query("DELETE FROM public.user_financial_data WHERE user_id = $1", [req.userId]);
    return res.json({ ok: true });
  } catch (error) {
    console.error("Erro ao excluir dados da conta:", error);
    return res.status(500).json({ error: "Não foi possível excluir os dados financeiros." });
  }
});

app.put("/api/data", requireUser, async (req, res) => {
  const data = req.body?.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return res.status(400).json({ error: "Formato de dados inválido." });
  }

  try {
    const result = await pool.query(
      `INSERT INTO public.user_financial_data (user_id, data, updated_at)
       VALUES ($1, $2::jsonb, now())
       ON CONFLICT (user_id)
       DO UPDATE SET data = EXCLUDED.data, updated_at = now()
       RETURNING updated_at`,
      [req.userId, JSON.stringify(data)]
    );
    return res.json({ ok: true, updatedAt: result.rows[0].updated_at });
  } catch (error) {
    console.error("Erro ao salvar dados:", error);
    return res.status(500).json({ error: "Não foi possível salvar seus dados." });
  }
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Serve o HTML com o SHA real do deploy do Render. Assim, qualquer commit
// publicado ganha uma versão única, mesmo quando index.html não foi alterado.
app.get(["/", "/index.html"], async (_req, res, next) => {
  try {
    const html = await readFile(path.join(__dirname, "index.html"), "utf8");
    const deployVersion = process.env.RENDER_GIT_COMMIT;
    const versionedHtml = deployVersion
      ? html.replace(
          /(<meta\\s+name=["']app-build["']\\s+content=["'])[^"']+(["'])/i,
          `$1${deployVersion}$2`
        )
      : html;
    res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    res.type("html").send(versionedHtml);
  } catch (error) {
    next(error);
  }
});

app.use(express.static(__dirname));
app.use((_req, res) => res.sendFile(path.join(__dirname, "index.html")));

app.listen(port, () => console.log(`Meu Financeiro ativo na porta ${port}`));
