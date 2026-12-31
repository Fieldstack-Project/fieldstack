// 앱 버전 매기기 — 원본은 루트 package.json의 version 하나뿐입니다.
//
//   pnpm version:set 0.2.0          루트에 쓰고 apps/*·packages/*에 똑같이 옮김
//   pnpm version:set 0.2.0-beta.1   베타 (alpha.N < beta.N < rc.N < 꼬리표 없는 정식)
//   pnpm version:check              모두 같은지 확인만 (다르면 종료 코드 1)
//
// 기본 모듈(modules/*/module.json)은 각자 버전이 있어서 여기서 바꾸지 않습니다.

const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const VERSION_RULE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-(alpha|beta|rc)\.(0|[1-9]\d*))?$/;

function workspacePackageFiles(root = ROOT) {
  return ["apps", "packages"].flatMap((group) =>
    fs
      .readdirSync(path.join(root, group))
      .map((name) => path.join(root, group, name, "package.json"))
      .filter((file) => fs.existsSync(file)),
  );
}

function readVersion(file) {
  return JSON.parse(fs.readFileSync(file, "utf-8")).version;
}

/** version 줄만 바꾸고 나머지 글(줄바꿈·순서)은 그대로 둔다 */
function writeVersion(file, version) {
  const text = fs.readFileSync(file, "utf-8");
  const next = text.replace(/^( {2}"version": ")[^"]*(")/m, `$1${version}$2`);
  if (JSON.parse(next).version !== version) throw new Error(`version 줄을 찾지 못했습니다: ${file}`);
  if (next !== text) fs.writeFileSync(file, next);
}

/** 규칙에 어긋난 것의 목록 (비어 있으면 모두 맞음) */
function findProblems(root = ROOT) {
  const version = readVersion(path.join(root, "package.json"));
  const problems = [];
  if (!VERSION_RULE.test(version ?? "")) problems.push(`package.json: 버전 규칙에 맞지 않습니다 (${version})`);
  for (const file of workspacePackageFiles(root)) {
    const own = readVersion(file);
    if (own !== version) problems.push(`${path.relative(root, file)}: ${own} (루트는 ${version})`);
  }
  return problems;
}

function setVersion(version, root = ROOT) {
  if (!VERSION_RULE.test(version ?? "")) {
    throw new Error(`버전은 0.2.0, 0.2.0-alpha.1, 0.2.0-beta.1, 0.2.0-rc.1 모양이어야 합니다 (받은 값: ${version ?? "없음"})`);
  }
  for (const file of [path.join(root, "package.json"), ...workspacePackageFiles(root)]) writeVersion(file, version);
}

module.exports = { findProblems, setVersion };

if (require.main === module) {
  const [command, version] = process.argv.slice(2);
  try {
    if (command === "set") setVersion(version);
    else if (command !== "check") throw new Error("사용법: node scripts/version.js set <버전> | check");
    const problems = findProblems();
    if (problems.length > 0) throw new Error(`버전이 서로 다릅니다 (pnpm version:set으로 맞추세요):\n  ${problems.join("\n  ")}`);
    console.log(`Fieldstack ${readVersion(path.join(ROOT, "package.json"))}`);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
