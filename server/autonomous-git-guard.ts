// OS-level read-only git wrapper for unattended autonomous turns: hard-blocks force/mirror/all pushes,
// deleting main/master, explicit pushes targeting main/master, and bare/HEAD `git push` when targeting main/master.
// Feature branches (e.g. feat/*) and all non-push git commands pass straight through to the real git binary.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";

import { DATA_DIR } from "./config.ts";

const AUTONOMOUS_SOURCES = new Set(["schedule", "webhook", "app_event", "limit_reset"]);

/** True only for unattended autonomous turns (schedule/webhook/app_event/limit_reset).
 * Explicitly excludes interactive user turns and `manual` test runs. */
export function isAutonomousNoMainPushTurn(opts?: { automationSource?: string }): boolean {
  if (!opts) return false;
  if (opts.automationSource && AUTONOMOUS_SOURCES.has(opts.automationSource)) return true;
  return false;
}

/** Prepends a guard directory to PATH without duplicating it. */
export function prependGuardPath(currentPath: string | undefined, guardDir: string): string {
  const parts = (currentPath ?? "").split(delimiter).filter(Boolean);
  if (parts[0] === guardDir) return parts.join(delimiter);
  return [guardDir, ...parts.filter((part) => part !== guardDir)].join(delimiter);
}

const GUARD_SCRIPT = `#!/bin/sh
# AUTONOMOUS_GIT_GUARD v2 — blocks pushing to main/master or force/mirror/all pushes during unattended turns.
set -eu

SELF_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
REAL_GIT=""
OLD_IFS="$IFS"
IFS=":"
for dir in \${PATH:-}; do
  [ -n "$dir" ] || continue
  [ "$dir" = "$SELF_DIR" ] && continue
  if [ -x "$dir/git" ] && [ ! -d "$dir/git" ]; then
    REAL_GIT="$dir/git"
    break
  fi
done
IFS="$OLD_IFS"

if [ -z "$REAL_GIT" ]; then
  echo "AUTONOMOUS_GIT_GUARD: unable to locate real git binary in PATH" >&2
  exit 127
fi

block() {
  echo "AUTONOMOUS_GIT_GUARD: blocked ($1). Pushing to main/master or force/mirror/all push is forbidden in unattended autonomous turns. Push to a feature branch (e.g. feat/*) instead." >&2
  exit 126
}

is_protected_branch() {
  b="$1"
  b="\${b#refs/heads/}"
  [ "$b" = "main" ] || [ "$b" = "master" ]
}

REPO_DIR=""
GIT_DIR_FLAG=""
SUBCMD=""
PAST_SUBCMD=0
IS_DELETE=0
HAS_REMOTE_FLAG=0
POS_COUNT=0
REMOTE=""
HAS_REFSPEC=0
END_OF_OPTS=0

run_real_git_query() {
  if [ -n "$GIT_DIR_FLAG" ]; then
    "$REAL_GIT" --git-dir="$GIT_DIR_FLAG" "$@" 2>/dev/null || true
  elif [ -n "$REPO_DIR" ]; then
    "$REAL_GIT" -C "$REPO_DIR" "$@" 2>/dev/null || true
  else
    "$REAL_GIT" "$@" 2>/dev/null || true
  fi
}

current_branch() {
  br="$(run_real_git_query symbolic-ref --short HEAD)"
  if [ -z "$br" ]; then
    br="$(run_real_git_query rev-parse --abbrev-ref HEAD)"
  fi
  printf '%s' "$br"
}

check_refspec() {
  spec="$1"
  HAS_REFSPEC=1
  case "$spec" in
    +*)
      block "force refspec $spec"
      ;;
  esac
  case "$spec" in
    *:*)
      dst="\${spec#*:}"
      if [ "$dst" = "HEAD" ]; then
        cur="$(current_branch)"
        if is_protected_branch "$cur"; then
          block "push refspec targeting HEAD ($cur)"
        fi
      elif is_protected_branch "$dst"; then
        block "push refspec targeting $dst"
      fi
      ;;
    HEAD)
      cur="$(current_branch)"
      if is_protected_branch "$cur"; then
        block "push HEAD while on $cur"
      fi
      ;;
    *)
      if [ "$IS_DELETE" -eq 1 ] && is_protected_branch "$spec"; then
        block "delete protected branch $spec"
      fi
      if is_protected_branch "$spec"; then
        block "push targeting $spec"
      fi
      ;;
  esac
}

i=1
argc=$#
while [ "$i" -le "$argc" ]; do
  eval "arg=\\"\\\${$i}\\""
  if [ "$PAST_SUBCMD" -eq 0 ]; then
    case "$arg" in
      -C)
        i=$((i + 1))
        if [ "$i" -le "$argc" ]; then
          eval "next=\\"\\\${$i}\\""
          if [ -n "$REPO_DIR" ]; then
            case "$next" in
              /*) REPO_DIR="$next" ;;
              *) REPO_DIR="$REPO_DIR/$next" ;;
            esac
          else
            REPO_DIR="$next"
          fi
        fi
        ;;
      -c|--git-dir|--work-tree|--namespace|--super-prefix|--config-env|--exec-path)
        opt="$arg"
        i=$((i + 1))
        if [ "$opt" = "--git-dir" ] && [ "$i" -le "$argc" ]; then
          eval "GIT_DIR_FLAG=\\"\\\${$i}\\""
        fi
        ;;
      --git-dir=*)
        GIT_DIR_FLAG="\${arg#--git-dir=}"
        ;;
      -C*)
        next="\${arg#-C}"
        if [ -n "$REPO_DIR" ]; then
          case "$next" in
            /*) REPO_DIR="$next" ;;
            *) REPO_DIR="$REPO_DIR/$next" ;;
          esac
        else
          REPO_DIR="$next"
        fi
        ;;
      -c*|--work-tree=*|--namespace=*|--super-prefix=*|--config-env=*|--exec-path=*|-*)
        ;;
      *)
        SUBCMD="$arg"
        PAST_SUBCMD=1
        ;;
    esac
  else
    if [ "$SUBCMD" != "push" ]; then
      exec "$REAL_GIT" "$@"
    fi
    if [ "$END_OF_OPTS" -eq 0 ]; then
      case "$arg" in
        --)
          END_OF_OPTS=1
          ;;
        --force|-f|--force-with-lease|--force-with-lease=*|--force-if-includes)
          block "force push flag $arg"
          ;;
        --no-force-if-includes)
          ;;
        --mirror)
          block "mirror push"
          ;;
        --all)
          block "--all push"
          ;;
        --delete|-d)
          IS_DELETE=1
          ;;
        --repo)
          HAS_REMOTE_FLAG=1
          i=$((i + 1))
          ;;
        --repo=*)
          HAS_REMOTE_FLAG=1
          ;;
        --receive-pack|--exec|--push-option|-o|--signed)
          i=$((i + 1))
          ;;
        --receive-pack=*|--exec=*|--push-option=*|--signed=*|--*=*)
          ;;
        -*)
          flags="\${arg#-}"
          case "$flags" in
            *f*) block "force push flag $arg" ;;
          esac
          case "$flags" in
            *d*) IS_DELETE=1 ;;
          esac
          ;;
        *)
          POS_COUNT=$((POS_COUNT + 1))
          if [ "$HAS_REMOTE_FLAG" -eq 0 ] && [ "$POS_COUNT" -eq 1 ]; then
            REMOTE="$arg"
          else
            check_refspec "$arg"
          fi
          ;;
      esac
    else
      POS_COUNT=$((POS_COUNT + 1))
      if [ "$HAS_REMOTE_FLAG" -eq 0 ] && [ "$POS_COUNT" -eq 1 ]; then
        REMOTE="$arg"
      else
        check_refspec "$arg"
      fi
    fi
  fi
  i=$((i + 1))
done

if [ "$SUBCMD" != "push" ]; then
  exec "$REAL_GIT" "$@"
fi

if [ "$HAS_REFSPEC" -eq 0 ]; then
  CURRENT_BRANCH="$(current_branch)"
  if is_protected_branch "$CURRENT_BRANCH"; then
    block "bare git push while HEAD is on $CURRENT_BRANCH"
  fi
  if [ -n "$CURRENT_BRANCH" ] && [ "$CURRENT_BRANCH" != "HEAD" ]; then
    UPSTREAM_MERGE="$(run_real_git_query config --get "branch.$CURRENT_BRANCH.merge")"
    if is_protected_branch "$UPSTREAM_MERGE"; then
      block "bare git push whose upstream tracks $UPSTREAM_MERGE"
    fi
  fi
fi

exec "$REAL_GIT" "$@"
`;

/** Ensures the read-only `<runtime>/bin-guards/no-main-push` directory and POSIX `git` wrapper exist and are current. */
export function ensureNoMainPushGuardDir(runtimeDir = DATA_DIR): string {
  const dir = resolve(runtimeDir, "bin-guards", "no-main-push");
  const scriptPath = join(dir, "git");
  let upToDate = false;
  try {
    if (existsSync(scriptPath) && readFileSync(scriptPath, "utf8") === GUARD_SCRIPT) {
      upToDate = true;
    }
  } catch {
    upToDate = false;
  }
  if (!upToDate) {
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    try { chmodSync(dir, 0o755); } catch {}
    const tmpPath = join(dir, `.git.tmp.${process.pid}.${Date.now()}`);
    writeFileSync(tmpPath, GUARD_SCRIPT, { mode: 0o555 });
    try { chmodSync(scriptPath, 0o755); } catch {}
    renameSync(tmpPath, scriptPath);
  }
  try { chmodSync(scriptPath, 0o555); } catch {}
  try { chmodSync(dir, 0o555); } catch {}
  return dir;
}
