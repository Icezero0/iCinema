import { build } from 'esbuild';
import { mkdir, readFile } from 'node:fs/promises';
import { compileScript, parse } from 'vue/compiler-sfc';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const outputDir = path.resolve('node_modules/.cache/icinema-tests');
const testFiles = ['review.test', 'bilibili-history.test', 'bilibili-danmaku.test', 'juliang-room.test', 'hls-speed.test', 'statistics.test', 'statistics-activity.test', 'playback-diagnostics.test', 'hls-buffer-budget.test'];
await mkdir(outputDir, { recursive: true });
await build({
  entryPoints: testFiles.map(name => `tests/${name}.ts`), outdir: outputDir, outExtension: { '.js': '.mjs' },
  bundle: true, platform: 'node', format: 'esm',
  packages: 'external', alias: { '@': path.resolve('src') },
  define: { 'import.meta.env': '{}' },
  plugins: [{ name: 'component-state-tests', setup(builder) {
    builder.onLoad({ filter: /\.vue$/ }, async ({ path: filename }) => {
      if (!['BilibiliAccountControl.vue', 'RoomSettingsTab.vue', 'JuliangSourceControl.vue', 'RoomSourcePanel.vue', 'StatisticsPage.vue', 'StatisticsUserDialog.vue', 'PlaybackDiagnosticsPanel.vue'].some(name => filename.endsWith(name))) {
        return { contents: 'export default {}', loader: 'ts' };
      }
      const { descriptor } = parse(await readFile(filename, 'utf8'), { filename });
      const script = compileScript(descriptor, { id: 'bilibili-history-test', genDefaultAs: '__component' });
      return { contents: `${script.content}\n__component.render = () => null; export default __component;`, loader: 'ts' };
    });
  } }],
});
const result = spawnSync(process.execPath, ['--test', ...testFiles.map(name => path.join(outputDir, `${name}.mjs`))], { stdio: 'inherit' });
process.exitCode = result.status ?? 1;
