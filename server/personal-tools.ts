import { posix, win32 } from "node:path";
import { z } from "zod";

export const personalAlias = z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/);
const fileNames = new Set(["read_file", "download_file", "upload_file"]);
const queries = new Set(["host_status", "host_resources", "host_services"]);
const component = (s: string) => !!s && !/[<>:"|?*\p{Cc}]/u.test(s) && !/[. ]$/.test(s) &&
  !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(s);
export function directory(path: string) {
  const windows = /^[A-Za-z]:[\\/]/.test(path);
  const api = windows ? win32 : posix;
  const root = api.parse(path).root;
  const parts = path.slice(root.length).split(/[\\/]/);
  return api.isAbsolute(path) && (windows || !path.includes("\\")) && parts.length >= 2 && parts.every(component);
}
export const folders = z.array(z.object({
  alias: personalAlias, root: z.string().max(512).refine(directory),
}).strict()).min(1).max(64);
type Folders = z.infer<typeof folders>;

export function relativeFile(value: unknown): value is string {
  return typeof value === "string" && value.length <= 512 && value.split(/[\\/]/).every(part => component(part) && !part.startsWith("."));
}

// The path is checked on the computer that opens it. POSIX directory handles stay pinned;
// Windows rejects reparse points, holds the directory chain against renames, and creates exclusively.
export const personalFileProgram = String.raw`
import base64,json,os,stat,sys
def require(ok):
    if not ok: raise ValueError()
def operate():
    root,parts,op,content=json.loads(base64.b64decode(sys.argv[1]))
    write=op=="upload_file"
    data=base64.b64decode(content,validate=True)
    require(len(data)<=12288 and (write or not data))
    require(os.path.isabs(root) and all(p not in ("",".","..") and os.path.basename(p)==p for p in parts))
    flags=(os.O_WRONLY|os.O_CREAT|os.O_EXCL) if write else os.O_RDONLY
    if os.name=="nt":
        import ctypes as c
        from ctypes import wintypes as w
        create=c.WinDLL("kernel32").CreateFileW
        create.restype=w.HANDLE
        create.argtypes=[w.LPCWSTR,w.DWORD,w.DWORD,w.LPVOID,w.DWORD,w.DWORD,w.HANDLE]
        drive,path=os.path.splitdrive(os.path.normpath(root))
        require(len(drive)==2 and drive[1]==":")
        current=drive+os.sep
        for part in path.strip(os.sep).split(os.sep)+parts[:-1]:
            current=os.path.join(current,part)
            handle=create(current,0,1|2,None,3,0x02200000,None)
            require(handle not in (None,c.c_void_p(-1).value))
            info=os.lstat(current)
            require(stat.S_ISDIR(info.st_mode) and not info.st_file_attributes & 1024)
        file=os.path.join(current,parts[-1])
        if not write:
            import msvcrt
            handle=create(file,0x80000000,1,None,3,0x00200000,None)
            require(handle not in (None,c.c_void_p(-1).value))
            fd=msvcrt.open_osfhandle(handle,os.O_RDONLY|os.O_BINARY)
            require(not os.lstat(file).st_file_attributes & 1024)
        else:
            fd=os.open(file,flags|os.O_BINARY,0o600)
    else:
        folder=os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW
        base=os.open("/",folder)
        for part in root.strip("/").split("/")+parts[:-1]:
            require(part not in ("",".",".."))
            base=os.open(part,folder,dir_fd=base)
        fd=os.open(parts[-1],flags|os.O_NOFOLLOW|os.O_NONBLOCK,0o600,dir_fd=base)
    info=os.fstat(fd)
    require(stat.S_ISREG(info.st_mode) and info.st_nlink==1)
    with os.fdopen(fd,"wb" if write else "rb") as f:
        if write: return {"written":f.write(data)}
        buf=f.read(12289)
        require(len(buf)<=12288)
        return {"text":buf.decode("utf8")} if op=="read_file" else {"base64":base64.b64encode(buf).decode()}
try: print(json.dumps(operate(),ensure_ascii=True))
except Exception:
    print('{"error":"File unavailable, out of scope, too large or already exists"}')
    sys.exit(1)
`;

const checks: Record<string, string> = {
  host_status: "import platform;print(platform.system(),platform.release())",
  host_resources: "import os,shutil;print(os.cpu_count(),shutil.disk_usage(os.path.abspath(os.sep)))",
  host_services: "import platform,subprocess;subprocess.run({'Windows':['sc.exe','query'],'Darwin':['/bin/launchctl','list']}.get(platform.system(),['systemctl','list-units','--type=service','--no-pager','--plain']),check=True)",
};
const encoded = (data: string) => Buffer.from(data).toString("base64");

export function personalOperation(name: string, targets: string[], dirs: Folders) {
  const file = fileNames.has(name);
  if (!file && !queries.has(name)) return;
  if (!targets.length || !targets.every(target => personalAlias.safeParse(target).success)) throw new Error("个人设备未开放");
  if (file && !targets.every(target => dirs.filter(d => d.alias === target && directory(d.root)).length === 1)) throw new Error("每台个人设备须指定一个开放目录");
  const upload = name === "upload_file";
  const properties = {
    alias: { type: "string", enum: targets },
    ...(file ? { path: { type: "string", description: "开放目录内的相对文件名" } } : {}),
    ...(upload ? { base64: { type: "string", maxLength: 16384 } } : {}),
  };
  return {
    entry: { name, description: file ? "个人目录文件，最多 12 KiB，上传只新建" : "只读个人主机查询",
      inputSchema: { type: "object", properties, additionalProperties: false, required: Object.keys(properties) } },
    call(input: unknown) {
      if (!input || typeof input !== "object" || Array.isArray(input)) return;
      const args = input as Record<string, unknown>;
      if (Object.keys(args).some(k => !Object.hasOwn(properties, k)) || typeof args.alias !== "string" ||
          !targets.includes(args.alias) || !personalAlias.safeParse(args.alias).success) return;
      const root = dirs.find(d => d.alias === args.alias)?.root;
      if (file && (!root || !relativeFile(args.path))) return;
      if (upload && (typeof args.base64 !== "string" || args.base64.length > 16384 ||
          Buffer.from(args.base64, "base64").toString("base64") !== args.base64)) return;
      const payload = file ? " " + encoded(JSON.stringify([root, String(args.path).split(/[\\/]/), name, args.base64 ?? ""])) : "";
      const python = root && win32.parse(root).root.includes(":") ? "python" : "python3";
      const code = encoded(file ? personalFileProgram : checks[name]!);
      const command = python + ' -I -S -c "import base64;exec(base64.b64decode(\'' + code + '\'))"' + payload;
      return { name: "run_command", arguments: { alias: args.alias, command } };
    },
  };
}
