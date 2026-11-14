import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
export const before = `public class Fixture
{
    public int Root() => Caller();
    private int Caller() => Existing() + Removed();
    private int Existing() => 1;
    private int Removed() => 2;
}
`;
export const after = before.replace("Existing() + Removed()", "Existing() + Added()")
  .replace("Existing() => 1", "Existing() => 3").replace("Removed() => 2", "Added() => 4");

export const navigationCode = `namespace Navigation;
public interface IWorker { int Work(int value); }
public class Worker : IWorker
{
    public int Root() => Caller();
    public int Caller() => Existing(1);
    public int Existing(int value) => value + 1;
    public int Existing(string value) => value.Length;
    public int Work(int value) => Existing(value);
    public int Dispatch(IWorker worker) => worker.Work(1);
    public int CycleA() => CycleB();
    public int CycleB() => CycleA();
    public int Disconnected() => 42;
    public int MethodWithAnIntentionallyLongNameForLayoutVerification() => 7;
    public int Flow(int value)
    {
        int total = 0;
        try
        {
            if (value < 0) return -1;
            for (int i = 0; i < value; i++) total += Existing(i);
            while (total < 2) total++;
            switch (value) { case 0: total++; break; default: total += 2; break; }
        }
        catch (System.Exception) { return -2; }
        finally { total++; }
        return total;
    }
}
`;
export class Projects {
  constructor(readonly root: string) {}
  static async create() { return new Projects(await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "unknot-e2e-")))); }
  async project(name = "Fixture", code = before, folder = name) {
    const directory = path.join(this.root, folder);
    await fs.mkdir(directory, { recursive: true });
    const project = path.join(directory, name + ".csproj");
    await fs.writeFile(project, '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><NuGetAudit>false</NuGetAudit></PropertyGroup></Project>');
    await fs.writeFile(path.join(directory, "NuGet.Config"), '<configuration><packageSources><clear /></packageSources></configuration>');
    await fs.writeFile(path.join(directory, ".gitignore"), "obj/\nbin/\nignored/\n");
    await fs.writeFile(path.join(directory, "Code.cs"), code);
    await exec("dotnet", ["restore", project, "--ignore-failed-sources", "-v", "quiet"], { timeout: 60_000 });
    return { directory, project, source: path.join(directory, "Code.cs"), name };
  }
  async git(directory: string, ...args: string[]) {
    const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
    return (await exec("git", ["-C", directory, "-c", "user.name=Electron Tests", "-c", "user.email=e2e@example.invalid",
      "-c", "commit.gpgsign=false", "-c", "core.hooksPath=" + path.join(this.root, "no-hooks"), ...args],
    { env: { ...environment, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(this.root, "empty-git-config") }, timeout: 30_000 })).stdout.trim();
  }
  async repo(code = after) {
    const fixture = await this.project();
    await this.git(fixture.directory, "init", "-b", "main");
    await this.git(fixture.directory, "add", ".");
    await this.git(fixture.directory, "commit", "-m", "Baseline");
    await this.git(fixture.directory, "switch", "-c", "feature");
    await fs.writeFile(fixture.source, code);
    return fixture;
  }
  async remote(directory: string, name = "origin", branch = "main") {
    const bare = path.join(this.root, name + "-remote.git");
    await this.git(this.root, "init", "--bare", bare);
    await this.git(directory, "remote", "add", name, bare);
    await this.git(directory, "push", name, "main:refs/heads/" + branch);
    return bare;
  }
  async dispose() { await fs.rm(this.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
}
export type Project = Awaited<ReturnType<Projects["project"]>>;
