export interface FeishuProbeInput {
  appId: string;
  appSecret: string;
  domain?: "feishu" | "lark";
}

export interface FeishuProbeResult {
  ok: boolean;
  domain: "feishu" | "lark";
  botName?: string;
  botOpenId?: string;
  warning?: string;
  error?: string;
  elapsedMs: number;
}

function baseHost(domain: "feishu" | "lark"): string {
  return domain === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn";
}

/**
 * 探测飞书/Lark 应用凭据是否有效（换取 tenant_access_token 并尝试查询机器人基本信息）。
 * 返回结果绝不包含 appSecret 或 tenant_access_token。
 */
export async function probeFeishuCredentials(
  input: FeishuProbeInput,
  fetchImpl: typeof fetch = fetch,
): Promise<FeishuProbeResult> {
  const domain = input.domain ?? "feishu";
  const host = baseHost(domain);
  const startedAt = Date.now();

  let token: string | undefined;
  try {
    const response = await fetchImpl(`${host}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ app_id: input.appId, app_secret: input.appSecret }),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    const payload = (await response.json().catch(() => undefined)) as {
      code?: number;
      msg?: string;
      tenant_access_token?: string;
    } | undefined;
    if (!response.ok || !payload || payload.code !== 0 || !payload.tenant_access_token) {
      const reason = payload?.msg
        ? `${payload.msg}${payload.code !== undefined ? ` (code=${payload.code})` : ""}`
        : `HTTP ${response.status}`;
      return {
        ok: false,
        domain,
        error: `飞书凭据校验失败（${domain}）：${reason}`,
        elapsedMs: Date.now() - startedAt,
      };
    }
    token = payload.tenant_access_token;
  } catch (error) {
    return {
      ok: false,
      domain,
      error: `连接飞书开放平台失败（${domain}）：${error instanceof Error ? error.message : String(error)}`,
      elapsedMs: Date.now() - startedAt,
    };
  }

  // 凭据已确认有效，尽力读取机器人信息以辅助人工核对。
  try {
    const infoResponse = await fetchImpl(`${host}/open-apis/bot/v3/info`, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    const infoPayload = (await infoResponse.json().catch(() => undefined)) as {
      code?: number;
      msg?: string;
      bot?: { app_name?: string; open_id?: string; activate_status?: number };
    } | undefined;
    if (infoResponse.ok && infoPayload?.code === 0 && infoPayload.bot) {
      const bot = infoPayload.bot;
      const warnings: string[] = [];
      if (!bot.open_id) {
        warnings.push("未返回机器人 open_id，请确认已在飞书开放平台开启「机器人」能力");
      }
      if (typeof bot.activate_status === "number" && bot.activate_status !== 2) {
        warnings.push(`机器人激活状态异常 (activate_status=${bot.activate_status})，请确认应用已发布且启用`);
      }
      return {
        ok: true,
        domain,
        botName: bot.app_name || undefined,
        botOpenId: bot.open_id || undefined,
        ...(warnings.length > 0 ? { warning: warnings.join("；") } : {}),
        elapsedMs: Date.now() - startedAt,
      };
    }
    const warnReason = infoPayload?.msg
      ? `${infoPayload.msg}${infoPayload.code !== undefined ? ` (code=${infoPayload.code})` : ""}`
      : `HTTP ${infoResponse.status}`;
    return {
      ok: true,
      domain,
      warning: `凭据有效，但获取机器人信息失败：${warnReason}（请确认已在飞书开放平台启用机器人能力）`,
      elapsedMs: Date.now() - startedAt,
    };
  } catch (error) {
    return {
      ok: true,
      domain,
      warning: `凭据有效，但查询机器人信息超时或异常：${error instanceof Error ? error.message : String(error)}`,
      elapsedMs: Date.now() - startedAt,
    };
  }
}
