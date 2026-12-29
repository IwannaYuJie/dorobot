// Starts an MCP server whose program is written out in its own start command (`python3 -c "<code>" …`, `node -e
// "<code>" …`) with that text in a private file instead of on the command line.
import { Script } from "node:vm";

/** Half of Windows' 32,767-character command line (which the interpreter's and the bot box's own arguments share), and far
 * more than anyone types by hand after `-c`. */
export const INLINE_ARGS_MAX = 16 * 1024;

export interface StartCommand { command: string; args: string[] }

interface InlineProgram {
  /** The interpreter's own options, ending with the one that takes the code. */
  options: string[];
  code: string;
  /** What the program finds after its first argument. */
  args: string[];
  loader: string;
}

const PYTHON = /(?:^|[\\/])python(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i;
const PYTHON_FLAGS = /^-[bBdEIOPqRsSuv]+$/;
const PYTHON_CODE = /^-[bBdEIOPqRsSuv]*c$/;
/** Code whose treatment under `-c` depends on the version: 3.14 removes a common indent, and older ones refuse it; 3.9
 * accepts a byte-order mark, and newer ones refuse it. */
const VERSION_DEPENDENT = /^\ufeff|^(?:[ \t\f]*\r?\n)*[ \t\f]+[^\s]/;

/** Runs under the interpreter's own `-c`, so sys.path, sys.flags, `__main__` and the missing `__file__` are already the
 * program's. It imports nothing that a file in the working folder could shadow, and removes the file before the program
 * runs: a file that is still there means the program never started. */
const PYTHON_LOADER = `def _omb_start(main):
    import sys
    system = __import__("nt" if sys.platform == "win32" else "posix")
    with open(sys.argv[1], "rb") as file:
        code, *args = [part.decode(sys.getfilesystemencoding(), sys.getfilesystemencodeerrors()) for part in file.read().split(b"\\0")]
    try:
        system.unlink(sys.argv[1])
    except OSError as e:
        if e.errno not in (16, 30): raise
    sys.argv[1:] = args
    if hasattr(sys, "orig_argv"):
        sys.orig_argv[-2:] = [code, *args]
    del main["_omb_start"]
    exec(compile(code, "<string>", "exec", 0, True), main)
_omb_start(globals())`;

const NODE = /(?:^|[\\/])node(?:\.exe)?$/i;
const NODE_CODE = /^(?:-e|--eval)$/;
const NODE_FLAG = /^--(?:no-warnings|no-deprecation|trace-warnings|trace-deprecation|trace-uncaught|enable-source-maps|expose-gc|use-system-ca|use-openssl-ca|use-bundled-ca|use-env-proxy|(?:max-old-space-size|max-semi-space-size|stack-size|unhandled-rejections|disable-warning|dns-result-order|env-file)=.+)$/;

/** Runs under node's own `-e`, which has already made `require`, `module` and the other globals of its code. As with
 * Python, the file is gone before the program runs. process._eval is what child_process.fork() leaves out of a child's
 * options. A program that uses import() also gets node's "experimental" warning for the vm constant on stderr. */
const NODE_LOADER = `(() => {
  const fs = require("node:fs"), vm = require("node:vm"), file = process.argv[1];
  const start = JSON.parse(fs.readFileSync(file, "utf8"));
  try { fs.unlinkSync(file); } catch (e) { if (e.code !== "EROFS" && e.code !== "EBUSY") throw e; }
  process.argv.splice(1, 1, ...start.args);
  process.execArgv.splice(0, process.execArgv.length, ...start.options, start.code);
  Object.defineProperty(process, "_eval", { ...Object.getOwnPropertyDescriptor(process, "_eval"), value: start.code });
  vm.runInThisContext(start.code, { filename: "[eval]",
    importModuleDynamically: vm.constants?.USE_MAIN_CONTEXT_DEFAULT_LOADER ?? ((name) => import(name)) });
})()`;

function pythonProgram(args: readonly string[]): InlineProgram | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (PYTHON_CODE.test(arg)) {
      const code = args[i + 1];
      return code === undefined || VERSION_DEPENDENT.test(code) ? null : { options: args.slice(0, i + 1), code, args: args.slice(i + 2), loader: PYTHON_LOADER };
    }
    if (arg === "-W" || arg === "-X") i++;
    else if (!PYTHON_FLAGS.test(arg) && !/^-[WX]./.test(arg)) return null;
  }
  return null;
}

function nodeProgram(args: readonly string[]): InlineProgram | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (NODE_CODE.test(arg)) {
      const code = args[i + 1];
      const rest = args.slice(i + 2);
      // node reads options after the code too, up to the first argument without a dash; `--` ends them and is dropped.
      if (code === undefined || (rest[0]?.startsWith("-") && rest[0] !== "--") || !isClassicScript(code)) return null;
      return { options: args.slice(0, i + 1), code, args: rest[0] === "--" ? rest.slice(1) : rest, loader: NODE_LOADER };
    }
    if (!NODE_FLAG.test(arg)) return null;
  }
  return null;
}

/** node runs `-e` code that does not parse as a classic script as an ES module or as TypeScript instead. */
function isClassicScript(code: string): boolean {
  try { new Script(code, { filename: "[eval]" }); return true; } catch { return false; }
}

/** The program in a start command that is too long for one; null when the command is started as it is. */
function inlineProgram(command: string, args: readonly string[]): InlineProgram | null {
  if (args.reduce((sum, arg) => sum + arg.length, 0) <= INLINE_ARGS_MAX || args.some((arg) => arg.includes("\0"))) return null;
  return PYTHON.test(command) ? pythonProgram(args) : NODE.test(command) ? nodeProgram(args) : null;
}

/** A read-only bind inside a bot box is removed by the parent when its process exits. */
export function stageInlineProgram(server: StartCommand, store: (data: string) => string): StartCommand {
  const program = inlineProgram(server.command, server.args);
  if (!program) return server;
  const { options, code, args, loader } = program;
  const path = store(loader === PYTHON_LOADER ? [code, ...args].join("\0") : JSON.stringify({ options, code, args }));
  return { command: server.command, args: [...options, loader, path] };
}
