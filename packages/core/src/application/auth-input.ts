import type { PlatformRequestContext } from "../ports/platform/types.js";
import type { BackendAuthPrompt, LoginMethodInfo } from "../ports/agent/types.js";

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new Error("认证流程已中止或超时。"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("认证流程已中止或超时。"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** 将 Backend 认证 prompt 路由到请求级临时控制面，不生成普通消息或命令。 */
export async function requestAuthenticationInput(
  request: BackendAuthPrompt,
  method: Pick<LoginMethodInfo, "providerId" | "providerName" | "type">,
  context: PlatformRequestContext | undefined,
): Promise<string> {
  if (request.signal?.aborted) {
    throw new Error("认证流程已中止或超时。");
  }
  if (request.type === "select") {
    if (request.options.length === 0) {
      throw new Error("当前认证流程没有可选项。");
    }
    if (request.options.length === 1) return request.options[0]!.id;
  }
  if (request.type === "secret") {
    if (!context?.requestSecret) {
      throw new Error("当前渠道没有独立的秘密输入能力；请使用可信 CLI。");
    }
    return raceWithAbort(
      context.requestSecret({
        purpose: method.type === "api_key" ? "api_key" : "auth_secret",
        providerId: method.providerId,
        title: `${method.providerName} ${method.type === "api_key" ? "API Key" : "认证信息"}`,
        message: request.message,
        placeholder: request.placeholder,
        maxLength: 1000,
        timeoutMs: 10 * 60 * 1000,
      }),
      request.signal,
    );
  }
  if (!context?.requestInput) {
    throw new Error(
      request.type === "select"
        ? "该登录流程需要多项选择，当前渠道不支持请求级选择交互。"
        : "该登录流程需要额外文本或手动授权码，当前渠道不支持请求级输入。",
    );
  }
  return raceWithAbort(
    context.requestInput({
      type: request.type,
      purpose: "authentication",
      providerId: method.providerId,
      title: `${method.providerName} 认证`,
      message: request.message,
      placeholder: request.type === "select" ? "请选择" : request.placeholder,
      options: request.type === "select"
        ? request.options.map((option) => ({
            label: option.label,
            value: option.id,
            description: option.description,
          }))
        : undefined,
      maxLength: 1000,
      timeoutMs: 10 * 60 * 1000,
    }),
    request.signal,
  );
}
