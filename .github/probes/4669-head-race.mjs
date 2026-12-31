import cp from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";

const execFile = cp.execFile;
let switched = false;
let replaced = false;
cp.execFile = function (file, args, options, callback) {
  if (file !== "git" || args[0] !== "-C" || path.relative(process.env.PROBE_DESK, args[1]) !== "") {
    return Reflect.apply(execFile, this, arguments);
  }
  return execFile(file, args, options, (error, stdout, stderr) => {
    if (!error && args[2] === "switch" && args[3] === "--no-guess") {
      switched = true;
      process.stderr.write("4669: switched\n");
    }
    if (!error && switched && args[2] === "rev-parse" && args.includes("--absolute-git-dir")) {
      const scenario = readFileSync(process.env.PROBE_CONTROL, "utf8");
      if (scenario === "sustained" || scenario === "once" && !replaced) {
        const head = path.join(process.env.PROBE_DESK, ".git", "HEAD");
        writeFileSync(`${head}.lock`, readFileSync(head), { flag: "wx" });
        renameSync(`${head}.lock`, head);
        replaced = true;
        process.stderr.write("4669: replaced HEAD\n");
      }
    }
    callback(error, stdout, stderr);
  });
};
syncBuiltinESMExports();
