import { access, mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Command } from "commander";
import { saveDefaultDataDir } from "../config/cli-defaults.js";
import { resolveServicePaths } from "../config/service-config.js";

const INSTANCE_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export interface InitOptions {
  dataDir?: string;
  feishuInstance: string;
  groupMode: "disabled" | "mention" | "open";
  replyInThread: boolean;
  domain: "feishu" | "lark";
  feishu: boolean;
  force?: boolean;
  saveDefault?: boolean;
}

export interface InitializeDataDirResult {
  dataDir: string;
  configPath: string;
  envExamplePath: string;
  created: string[];
  skipped: string[];
  savedDefaultPath?: string;
}

export async function initializeDataDir(
  options: InitOptions,
  env: NodeJS.ProcessEnv = process.env,
): Promise<InitializeDataDirResult> {
  const { dataDir, configPath } = resolveServicePaths({ dataDir: options.dataDir }, env);

  if (options.feishu) {
    if (!INSTANCE_NAME_PATTERN.test(options.feishuInstance)) {
      throw new Error(`飞书实例名称无效: ${options.feishuInstance}（须为 1–32 个小写字母、数字、下划线或连字符，且以小写字母开头）`);
    }
    if (!["disabled", "mention", "open"].includes(options.groupMode)) {
      throw new Error(`无效的 group-mode: ${options.groupMode}（支持 disabled、mention、open）`);
    }
    if (!["feishu", "lark"].includes(options.domain)) {
      throw new Error(`无效的 domain: ${options.domain}（支持 feishu、lark）`);
    }
  }

  const configDir = resolve(dataDir, "config");
  const homesDir = resolve(dataDir, "homes");
  await mkdir(configDir, { recursive: true });
  await mkdir(homesDir, { recursive: true });

  const envPrefix = `FEISHU_${options.feishuInstance.replace(/-/g, "_").toUpperCase()}`;
  const appIdEnv = `${envPrefix}_APP_ID`;
  const appSecretEnv = `${envPrefix}_APP_SECRET`;

  const serviceTemplate = options.feishu
    ? {
        agent: { maxPendingOperationsPerUser: 8 },
        channels: {
          feishu: {
            instances: {
              [options.feishuInstance]: {
                enabled: true,
                groupMode: options.groupMode,
                replyInThread: options.replyInThread,
                appIdEnv,
                appSecretEnv,
                ...(options.domain !== "feishu" ? { domain: options.domain } : {}),
              },
            },
          },
        },
      }
    : {
        agent: { maxPendingOperationsPerUser: 8 },
        channels: {
          feishu: {
            instances: {},
          },
        },
      };

  const envExamplePath = resolve(configDir, "daemon.env.example");
  const formattedDataDir = /[\s#"'\\=]/.test(dataDir)
    ? `"${dataDir.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
    : dataDir;
  const envExampleContent = [
    "# DI 守护进程环境变量模板（请复制为 daemon.env 并执行 chmod 600，切勿提交到版本库）",
    `PI_SERVICE_DATA_DIR=${formattedDataDir}`,
    "",
    ...(options.feishu
      ? [
          `# 飞书应用实例 "${options.feishuInstance}" 凭据`,
          `${appIdEnv}=`,
          `${appSecretEnv}=`,
          "",
        ]
      : []),
    "# 可选：若直接通过环境变量向 pi 内置供应商提供凭据，可取消注释",
    "# OPENAI_API_KEY=",
    "# ANTHROPIC_API_KEY=",
    "# GEMINI_API_KEY=",
    "",
  ].join("\n");

  const created: string[] = [];
  const skipped: string[] = [];

  if (options.force || !(await exists(configPath))) {
    await writeFile(configPath, `${JSON.stringify(serviceTemplate, null, 2)}\n`, "utf-8");
    created.push(configPath);
  } else {
    skipped.push(configPath);
  }

  if (options.force || !(await exists(envExamplePath))) {
    await writeFile(envExamplePath, envExampleContent, "utf-8");
    created.push(envExamplePath);
  } else {
    skipped.push(envExamplePath);
  }

  let savedDefaultPath: string | undefined;
  if (options.saveDefault) {
    savedDefaultPath = await saveDefaultDataDir(dataDir, { env });
  }

  return { dataDir, configPath, envExamplePath, created, skipped, savedDefaultPath };
}

export function registerInitCommand(program: Command): void {
  program
    .command("init")
    .description("[脚本/非交互] 初始化数据目录与默认配置模板（交互部署请用 di setup）")
    .option("--data-dir <path>", "数据目录（优先级：--data-dir > PI_SERVICE_DATA_DIR > 已保存默认目录 > ./data）")
    .option("--feishu-instance <name>", "默认飞书应用实例名称", "default")
    .option("--group-mode <mode>", "飞书群聊模式（disabled|mention|open）", "disabled")
    .option("--no-reply-in-thread", "群聊回复不自动进入话题")
    .option("--domain <domain>", "飞书服务区域（feishu|lark）", "feishu")
    .option("--no-feishu", "不预置飞书实例（仅初始化数据目录）")
    .option("--save-default", "将该数据目录记住为本机 CLI 默认目录（后续命令可省略 --data-dir）")
    .option("--force", "覆盖已存在的 service.json 与 daemon.env.example")
    .action(async function (this: Command, options: InitOptions) {
      const globals = this.optsWithGlobals() as { dataDir?: string };
      const dataDirInput = options.dataDir ?? globals.dataDir;
      const result = await initializeDataDir({ ...options, dataDir: dataDirInput }, process.env);

      const dirFlag = dataDirInput && !options.saveDefault ? ` --data-dir ${result.dataDir}` : "";
      console.log(`初始化完成，数据目录：${result.dataDir}`);
      for (const path of result.created) console.log(`  [已写入] ${path}`);
      for (const path of result.skipped) console.log(`  [已跳过] ${path}（已存在，如需覆盖请使用 --force）`);
      if (result.savedDefaultPath) {
        console.log(`  [已记住默认目录] ${result.savedDefaultPath}`);
      }
      console.log("");
      console.log("下一步（也可直接运行 di setup 一站式引导配置）：");
      console.log("  1. 配置全局模型与凭据（二选一或同时配置）：");
      console.log(`     - 内置供应商：di${dirFlag} admin auth set anthropic && di${dirFlag} admin model default anthropic/claude-sonnet-4-5`);
      console.log(`     - 自定义中转：di${dirFlag} admin provider add my-proxy https://api.example.com/v1 --models gpt-4o && di${dirFlag} admin auth set my-proxy && di${dirFlag} admin model default my-proxy/gpt-4o`);
      if (options.feishu) {
        console.log("  2. 录入飞书凭据（自动写入 0600 权限 daemon.env，后续 daemon/doctor 将自动加载）：");
        console.log(`     di${dirFlag} channel feishu auth ${options.feishuInstance} --verify`);
        console.log(`     （如需接入更多机器人：di${dirFlag} channel feishu add <实例名>）`);
        console.log(`  3. 执行部署自检：di${dirFlag} doctor --probe`);
        console.log(`  4. 本地冒烟测试：di${dirFlag} ask --no-session "你好"`);
        console.log(`  5. 安装并启动后台服务：di${dirFlag} service install`);
      } else {
        console.log(`  2. 执行部署自检：di${dirFlag} doctor`);
        console.log(`  3. 本地冒烟测试：di${dirFlag} ask --no-session "你好"`);
        console.log(`  4. 后续如需接入飞书机器人：di${dirFlag} channel feishu add default`);
      }
    });
}
