import { deployCli } from '../../../../scripts/deploy/deploy.mjs';
import { readSettings } from '../../../../scripts/deploy/common.mjs';

const [home, envFile, sha] = process.argv.slice(2);
const settings = readSettings({ home, envFile });
try {
  await deployCli(['deploy', sha, '--foreground'], {
    settings,
    run: async () => { throw new Error('unexpected external command from competing deploy'); },
  });
  process.exitCode = 1;
} catch (error) {
  console.log(error.message);
  if (error.message !== 'deploy_locked') process.exitCode = 1;
}
