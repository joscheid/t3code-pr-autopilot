import { describe, expect, test } from "bun:test";
import { renderSystemdUnit } from "../src/cli.ts";

describe("renderSystemdUnit", () => {
  test("points at this checkout, the given bun, and a PATH that reaches gh/t3/git", () => {
    const unit = renderSystemdUnit({
      workingDirectory: "/opt/gh-listen-and-act",
      bunPath: "/usr/local/bin/bun",
      pathDirs: ["/home/me/.local/bin", "/usr/bin"],
      configPath: "/etc/gh-listen.json",
    });
    expect(unit).toContain("WorkingDirectory=/opt/gh-listen-and-act");
    expect(unit).toContain("Environment=PATH=/home/me/.local/bin:/usr/bin");
    expect(unit).toContain(
      "ExecStart=/usr/local/bin/bun run /opt/gh-listen-and-act/src/cli.ts start --config /etc/gh-listen.json",
    );
    expect(unit).toContain("WantedBy=default.target");
  });
});
