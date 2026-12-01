// Builds one self-contained HTML demo of the Channels and Learning pages.
// Usage: node demo/build.mjs <esbuild package dir> <out.html>
// It reuses dist/app.css from `bb plugin build`, so the pages carry the plugin's real styles.
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const [esbuildDir, out] = process.argv.slice(2);
if (!esbuildDir || !out) { console.error('Usage: node demo/build.mjs <esbuild package dir> <out.html>'); process.exit(1); }
const esbuild = createRequire(resolve(esbuildDir, 'package.json'))('esbuild');

const stub = resolve(root, 'demo/node-stub.ts');
const result = await esbuild.build({
  entryPoints: [resolve(root, 'demo/demo.tsx')], bundle: true, write: false, format: 'iife', platform: 'browser', target: 'es2022',
  minify: true, jsx: 'automatic', legalComments: 'none', nodePaths: [resolve(root, 'node_modules')],
  alias: { 'node:fs': stub, 'node:crypto': stub, 'node:timers/promises': stub },
  define: { 'process.env.NODE_ENV': '"production"' },
});
const js = result.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
const appCss = readFileSync(resolve(root, 'dist/app.css'), 'utf8');

// Host theme tokens the plugin's classes read. BB supplies these at runtime; the demo defines a neutral set.
const light = `--background:#ffffff;--foreground:#17181c;--card:#ffffff;--card-foreground:#17181c;--popover:#ffffff;--popover-foreground:#17181c;
  --primary:#3b5bdb;--primary-foreground:#ffffff;--muted:#f1f2f4;--muted-foreground:#636874;--accent:#eef0f3;--accent-foreground:#17181c;
  --destructive:#c92a2a;--border:#e2e4e9;--input:#e2e4e9;--ring:#748ffc;--radius:.5rem;--page:#f7f8fa;--banner:#fff8e6;--banner-fg:#6b4e00;`;
const dark = `--background:#16171b;--foreground:#ecedf0;--card:#1c1d22;--card-foreground:#ecedf0;--popover:#22242a;--popover-foreground:#ecedf0;
  --primary:#7c93ff;--primary-foreground:#0d1020;--muted:#262830;--muted-foreground:#9a9fab;--accent:#2a2c34;--accent-foreground:#ecedf0;
  --destructive:#ff6b6b;--border:#30323a;--input:#30323a;--ring:#7c93ff;--radius:.5rem;--page:#121316;--banner:#2b2410;--banner-fg:#f2d27a;`;

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Discord intake demo</title>
<style>
/* BB's host applies Tailwind's base reset to plugin content; the demo applies the same, layered under the utilities. */
@layer base{
*,::after,::before,::backdrop{box-sizing:border-box;margin:0;padding:0;border:0 solid;border-color:var(--border)}
button,input,select,textarea{font:inherit;color:inherit;background-color:transparent;border-radius:0;letter-spacing:inherit}
button{cursor:pointer}
ol,ul,menu{list-style:none}
h1,h2,h3,h4,h5,h6{font-size:inherit;font-weight:inherit}
table{border-collapse:collapse;text-indent:0;border-color:inherit}
svg{display:block;vertical-align:middle}
code,pre{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
a{color:inherit;text-decoration:inherit}
textarea{resize:vertical}
}
:root{${light}color-scheme:light}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){${dark}color-scheme:dark}}
:root[data-theme="dark"]{${dark}color-scheme:dark}
*,*::before,*::after{box-sizing:border-box}
html,body{margin:0}
body{background:var(--page);color:var(--foreground);font:14px/1.45 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
.demo-bar{display:flex;flex-wrap:wrap;align-items:center;gap:8px 16px;padding:8px 16px;background:var(--banner);color:var(--banner-fg);font-size:12px;border-bottom:1px solid var(--border)}
.demo-bar strong{font-weight:600}
.demo-bar button{margin-left:auto;font:inherit;color:inherit;background:transparent;border:1px solid currentColor;border-radius:6px;padding:2px 10px;cursor:pointer;opacity:.85}
.demo-frame{min-height:calc(100vh - 34px);background:var(--background)}
</style>
<style>${appCss}</style>
</head>
<body>
<div class="demo-bar" role="note"><span><strong>Demo on synthetic data.</strong> The router, ceiling and parser are the plugin's own code; Jev's answers are simulated, so its confidence here is rougher than the real model's. Nothing is sent anywhere.</span>
<span>Try: <code>Swap the save icon for a check #ui-small</code> in #storefront, or the same message as Discord user 300000000000000003.</span>
<button type="button" id="theme">Dark</button></div>
<div class="demo-frame" data-bb-plugin="discord-notifications"><div id="root"></div></div>
<script>
(function(){var r=document.documentElement,b=document.getElementById('theme');
function cur(){return r.dataset.theme||(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light')}
function label(){b.textContent=cur()==='dark'?'Light':'Dark'}
try{var s=localStorage.getItem('fv8-demo-theme');if(s)r.dataset.theme=s}catch(e){}
label();b.onclick=function(){r.dataset.theme=cur()==='dark'?'light':'dark';try{localStorage.setItem('fv8-demo-theme',r.dataset.theme)}catch(e){}label()};})();
</script>
<script>${js}</script>
</body>
</html>
`;
writeFileSync(out, html);
console.log(`${out} ${(html.length / 1024).toFixed(0)} KB`);
