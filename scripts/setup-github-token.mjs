#!/usr/bin/env node
/**
 * Safely stores GITHUB_TOKEN in .dev.vars (gitignored, chmod 600)
 * without echoing the token to the terminal or leaving it in shell history.
 *
 * Create a fine-grained PAT scoped ONLY to poemDead/bigflower-today with
 * Repository permissions -> Issues: Read and write.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const devVarsPath = path.resolve(process.cwd(), '.dev.vars');

function promptHidden(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: true,
    });

    const originalWrite = rl._writeToOutput;
    rl._writeToOutput = function writeHidden(str) {
      if (str.startsWith(question) || str === '\n' || str === '\r\n') {
        originalWrite.call(this, str);
      }
    };

    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(answer.trim());
    });
  });
}

async function main() {
  const token = await promptHidden(
    '请粘贴 GitHub Fine-grained PAT（仅需 Issues 读写权限，输入不会回显）：',
  );
  if (!token) {
    console.error('未输入任何 Token，已取消。');
    process.exit(1);
  }

  const lines = fs.existsSync(devVarsPath)
    ? fs.readFileSync(devVarsPath, 'utf8').split(/\r?\n/)
    : [];

  let updated = false;
  const nextLines = lines
    .filter((l, i, arr) => !(i === arr.length - 1 && l === ''))
    .map((line) => {
      if (line.startsWith('GITHUB_TOKEN=')) {
        updated = true;
        return `GITHUB_TOKEN=${token}`;
      }
      return line;
    });

  if (!updated) {
    nextLines.push(`GITHUB_TOKEN=${token}`);
  }

  fs.writeFileSync(devVarsPath, `${nextLines.join('\n')}\n`, { mode: 0o600 });
  fs.chmodSync(devVarsPath, 0o600);
  console.log('已安全写入 .dev.vars（权限 600，不进 Git）。');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
