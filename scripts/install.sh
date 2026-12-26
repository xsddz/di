#!/bin/sh
# DI 一键安装与升级脚本（支持 Linux x64/arm64 与 macOS arm64）
#
# 首次安装并进入交互向导：
#   curl -fsSL https://raw.githubusercontent.com/xsddz/di/main/scripts/install.sh | sh
#
# 仅安装/升级二进制，不进入向导：
#   curl -fsSL https://raw.githubusercontent.com/xsddz/di/main/scripts/install.sh | sh -s -- --no-setup
#
# 指定版本或使用离线本地二进制安装：
#   curl -fsSL https://raw.githubusercontent.com/xsddz/di/main/scripts/install.sh | sh -s -- --version v0.1.0
#   sh scripts/install.sh --from ./dist/di

set -eu

REPO="${DI_REPO:-xsddz/di}"
VERSION="latest"
INSTALL_DIR=""
LOCAL_BINARY=""
RUN_SETUP="auto"
VERIFY_CHECKSUM="1"

usage() {
  cat <<'EOF'
DI 一键安装 / 升级脚本

用法：
  install.sh [选项]

选项：
  --version <tag>       指定发布版本（例如 v0.1.0，默认 latest）
  --install-dir <dir>   指定安装目录（默认 /usr/local/bin，无权限时回落 ~/.local/bin）
  --from <path>         使用本地已有 di 二进制文件离线安装
  --setup               安装/升级完成后强制启动 di setup 向导
  --no-setup            安装完成后不启动 di setup 向导
  --no-verify           跳过 SHA256SUMS.txt 校验
  --repo <owner/name>   覆盖 GitHub 仓库（默认 xsddz/di）
  -h, --help            显示帮助
EOF
}

log() {
  printf '[di-install] %s\n' "$*"
}

warn() {
  printf '[di-install] 警告: %s\n' "$*" >&2
}

fail() {
  printf '[di-install] 错误: %s\n' "$*" >&2
  exit 1
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version)
      [ "$#" -ge 2 ] || fail "--version 需要参数"
      VERSION="$2"
      shift 2
      ;;
    --install-dir)
      [ "$#" -ge 2 ] || fail "--install-dir 需要参数"
      INSTALL_DIR="$2"
      shift 2
      ;;
    --from)
      [ "$#" -ge 2 ] || fail "--from 需要参数"
      LOCAL_BINARY="$2"
      shift 2
      ;;
    --setup)
      RUN_SETUP="yes"
      shift
      ;;
    --no-setup)
      RUN_SETUP="no"
      shift
      ;;
    --no-verify)
      VERIFY_CHECKSUM="0"
      shift
      ;;
    --repo)
      [ "$#" -ge 2 ] || fail "--repo 需要参数"
      REPO="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      fail "未知参数: $1（使用 --help 查看用法）"
      ;;
  esac
done

detect_target() {
  os_raw="$(uname -s)"
  arch_raw="$(uname -m)"

  case "$os_raw" in
    Linux) os="linux" ;;
    Darwin) os="darwin" ;;
    *) fail "不支持的操作系统: $os_raw（当前仅支持 Linux 与 macOS）" ;;
  esac

  case "$arch_raw" in
    x86_64|amd64) arch="x64" ;;
    aarch64|arm64) arch="arm64" ;;
    *) fail "不支持的 CPU 架构: $arch_raw（当前仅支持 x64 与 arm64）" ;;
  esac

  target="${os}-${arch}"
  case "$target" in
    linux-x64|linux-arm64|darwin-arm64) ;;
    *) fail "当前 Release 暂未预编译 ${target} 产物；请在同架构机器源码执行 pnpm build:binary 后通过 --from 安装。" ;;
  esac
  printf '%s' "$target"
}

download_file() {
  url="$1"
  dest="$2"
  if command -v curl >/dev/null 2>&1; then
    if [ -n "${GITHUB_TOKEN:-}" ]; then
      curl -fsSL --retry 3 --retry-delay 2 -H "Authorization: Bearer ${GITHUB_TOKEN}" "$url" -o "$dest"
    else
      curl -fsSL --retry 3 --retry-delay 2 "$url" -o "$dest"
    fi
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$dest" "$url"
  else
    fail "缺少 curl 或 wget，无法下载发布包。"
  fi
}

compute_sha256() {
  file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  else
    fail "缺少 sha256sum 或 shasum，无法校验安装包（可使用 --no-verify 跳过）。"
  fi
}

choose_install_dir() {
  if [ -n "$INSTALL_DIR" ]; then
    printf '%s' "$INSTALL_DIR"
    return
  fi
  if [ -w "/usr/local/bin" ] || [ "$(id -u)" -eq 0 ] || command -v sudo >/dev/null 2>&1; then
    printf '/usr/local/bin'
    return
  fi
  [ -n "${HOME:-}" ] || fail "未设置 HOME 环境变量，请使用 --install-dir 指定安装目录。"
  printf '%s/.local/bin' "$HOME"
}

nearest_existing_dir() {
  cur="$1"
  while [ ! -e "$cur" ]; do
    parent="$(dirname "$cur")"
    if [ "$parent" = "$cur" ]; then
      break
    fi
    cur="$parent"
  done
  printf '%s' "$cur"
}

install_binary_to_dir() {
  src="$1"
  dir="$2"
  dest="${dir}/di"
  need_sudo="0"

  check_dir="$(nearest_existing_dir "$dir")"
  if [ ! -d "$check_dir" ] || [ ! -w "$check_dir" ]; then
    need_sudo="1"
  fi

  if [ "$need_sudo" = "1" ] && [ "$(id -u)" -ne 0 ]; then
    if command -v sudo >/dev/null 2>&1; then
      log "需要管理员权限写入 ${dest}（使用 sudo）…"
      if sudo mkdir -p "$dir" && sudo install -m 0755 "$src" "${dest}.new" && sudo mv -f "${dest}.new" "$dest"; then
        return 0
      fi
    fi
    if [ -z "$INSTALL_DIR" ] && [ -n "${HOME:-}" ]; then
      fallback="${HOME}/.local/bin"
      warn "无法写入 ${dest}，自动改用当前用户目录 ${fallback}/di"
      mkdir -p "$fallback"
      cp "$src" "${fallback}/di.new"
      chmod 0755 "${fallback}/di.new"
      mv -f "${fallback}/di.new" "${fallback}/di"
      FINAL_BIN="${fallback}/di"
      return 0
    fi
    fail "无权写入目标目录 ${dir}，请使用 sudo 或指定 --install-dir ~/.local/bin。"
  fi

  mkdir -p "$dir"
  cp "$src" "${dest}.new"
  chmod 0755 "${dest}.new"
  mv -f "${dest}.new" "$dest"
  return 0
}

TMP_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM

TARGET_DIR="$(choose_install_dir)"
FINAL_BIN="${TARGET_DIR}/di"

WAS_INSTALLED="0"
if [ -x "$FINAL_BIN" ] || command -v di >/dev/null 2>&1; then
  WAS_INSTALLED="1"
fi

BIN_SOURCE="${TMP_DIR}/di"

if [ -n "$LOCAL_BINARY" ]; then
  [ -f "$LOCAL_BINARY" ] || fail "指定的本地文件不存在: ${LOCAL_BINARY}"
  log "使用本地二进制安装: ${LOCAL_BINARY}"
  cp "$LOCAL_BINARY" "$BIN_SOURCE"
  chmod 0755 "$BIN_SOURCE"
else
  TARGET="$(detect_target)"
  ASSET="di-${TARGET}"
  if [ "$VERSION" = "latest" ]; then
    BASE_URL="https://github.com/${REPO}/releases/latest/download"
  else
    BASE_URL="https://github.com/${REPO}/releases/download/${VERSION}"
  fi

  log "检测到平台：${TARGET}"
  log "正在下载 ${BASE_URL}/${ASSET} …"
  download_file "${BASE_URL}/${ASSET}" "$BIN_SOURCE" || fail "下载失败。请确认仓库 ${REPO} 已发布 ${VERSION} 版本的 ${ASSET} 产物。"
  chmod 0755 "$BIN_SOURCE"

  if [ "$VERIFY_CHECKSUM" = "1" ]; then
    SUMS_FILE="${TMP_DIR}/SHA256SUMS.txt"
    log "正在校验 SHA256SUMS.txt …"
    download_file "${BASE_URL}/SHA256SUMS.txt" "$SUMS_FILE" || fail "无法下载 SHA256SUMS.txt（如为测试构建可传 --no-verify）。"
    EXPECTED="$(awk -v name="$ASSET" '$2 == name || $2 == ("*" name) {print $1; exit}' "$SUMS_FILE")"
    [ -n "$EXPECTED" ] || fail "SHA256SUMS.txt 中未找到 ${ASSET} 的校验值。"
    ACTUAL="$(compute_sha256 "$BIN_SOURCE")"
    if [ "$EXPECTED" != "$ACTUAL" ]; then
      fail "SHA256 校验不匹配！预期 ${EXPECTED}，实际 ${ACTUAL}。"
    fi
    log "SHA256 校验通过。"
  fi
fi

install_binary_to_dir "$BIN_SOURCE" "$TARGET_DIR"

INSTALLED_VERSION="$("$FINAL_BIN" --version 2>/dev/null || printf 'unknown')"
log "安装完成：${FINAL_BIN} (v${INSTALLED_VERSION})"

case ":${PATH}:" in
  *":$(dirname "$FINAL_BIN"):"*) ;;
  *)
    warn "$(dirname "$FINAL_BIN") 不在当前 PATH 中，建议加入 shell 配置："
    warn "  export PATH=\"$(dirname "$FINAL_BIN"):\$PATH\""
    ;;
esac

if [ "$WAS_INSTALLED" = "1" ] && [ "$RUN_SETUP" = "auto" ]; then
  USER_SYSTEMD_UNIT="${XDG_CONFIG_HOME:-${HOME:-}/.config}/systemd/user/di.service"
  HAS_SYSTEM_UNIT=0
  [ -f "/etc/systemd/system/di.service" ] && HAS_SYSTEM_UNIT=1
  if [ "$HAS_SYSTEM_UNIT" = "1" ] || { [ -n "${HOME:-}" ] && { [ -f "$USER_SYSTEMD_UNIT" ] || [ -f "${HOME}/Library/LaunchAgents/local.di.daemon.plist" ]; }; }; then
    log "检测到已安装的 DI 后台服务，正在自动重启以加载新版本…"
    if [ "$HAS_SYSTEM_UNIT" = "1" ] && [ "$(id -u)" != "0" ] && command -v sudo >/dev/null 2>&1 && [ -r "/dev/tty" ]; then
      if sudo "$FINAL_BIN" service restart </dev/tty; then
        log "后台服务已重启完成。"
      else
        warn "自动重启后台服务失败，请手动执行：sudo ${FINAL_BIN} service restart"
      fi
    elif RESTART_ERR="$("$FINAL_BIN" service restart 2>&1)"; then
      log "后台服务已重启完成。"
    else
      warn "自动重启后台服务失败：${RESTART_ERR}"
      warn "请手动执行：${FINAL_BIN} service restart"
    fi
  fi
  log "升级完成！如需调整模型或飞书配置，可随时运行：${FINAL_BIN} setup"
  exit 0
fi

if [ "$RUN_SETUP" = "no" ]; then
  log "下一步：运行 ${FINAL_BIN} setup 启动一站式配置向导。"
  exit 0
fi

if [ -r "/dev/tty" ] && [ -w "/dev/tty" ]; then
  log "正在启动一站式配置向导 (di setup)…"
  "$FINAL_BIN" setup </dev/tty >/dev/tty 2>&1
else
  log "当前无交互终端，跳过向导。请在终端中运行：${FINAL_BIN} setup"
fi
