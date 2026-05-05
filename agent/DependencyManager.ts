import { execFile } from 'node:child_process';

export interface UpdateResult {
  updated: string[];
  duration: number;
  stdout: string;
  exitCode: number;
}

export class DependencyManager {
  private readonly cwd: string;
  private readonly packageManager: 'npm' | 'yarn' | 'pnpm';

  constructor(cwd: string, packageManager: 'npm' | 'yarn' | 'pnpm' = 'npm') {
    this.cwd = cwd;
    this.packageManager = packageManager;
  }

  async update(packages?: string[], registry?: string): Promise<UpdateResult> {
    const start = Date.now();

    const args = this.buildArgs(packages, registry);

    return new Promise((resolve) => {
      execFile(this.packageManager, args, { cwd: this.cwd, timeout: 120_000 }, (error, stdout, stderr) => {
        const duration = Date.now() - start;
        const exitCode = error ? (error as NodeJS.ErrnoException & { code?: number }).code === undefined ? 1 : 1 : 0;

        resolve({
          updated: packages ?? ['all'],
          duration,
          stdout: (stdout + '\n' + stderr).trim(),
          exitCode: error ? 1 : exitCode,
        });
      });
    });
  }

  async install(): Promise<UpdateResult> {
    const start = Date.now();
    const args = ['install'];

    return new Promise((resolve) => {
      execFile(this.packageManager, args, { cwd: this.cwd, timeout: 120_000 }, (error, stdout, stderr) => {
        resolve({
          updated: ['all'],
          duration: Date.now() - start,
          stdout: (stdout + '\n' + stderr).trim(),
          exitCode: error ? 1 : 0,
        });
      });
    });
  }

  private buildArgs(packages?: string[], registry?: string): string[] {
    const args: string[] = [];

    switch (this.packageManager) {
      case 'npm':
        args.push(packages ? 'update' : 'install');
        if (packages) args.push(...packages);
        if (registry) args.push('--registry', registry);
        break;
      case 'yarn':
        args.push(packages ? 'upgrade' : 'install');
        if (packages) args.push(...packages);
        if (registry) args.push('--registry', registry);
        break;
      case 'pnpm':
        args.push(packages ? 'update' : 'install');
        if (packages) args.push(...packages);
        if (registry) args.push('--registry', registry);
        break;
    }

    return args;
  }
}
