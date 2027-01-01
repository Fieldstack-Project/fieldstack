// 첫 화면이 그려지기 전에 이 기기에서 마지막으로 쓴 테마·모드를 <html> 에 붙인다 (밝은 화면이 번쩍하지 않게).
// 앱이 뜨면 src/lib/theme.ts 가 이어받고, 로그인하면 서버의 개인 설정으로 다시 맞춘다. 규칙은 theme.ts 와 같아야 한다.
(function () {
  var theme = null;
  var mode = null;
  try {
    theme = localStorage.getItem("fs_theme_name");
    mode = localStorage.getItem("fs_theme");
  } catch (e) {
    /* 저장소를 못 쓰면 기본값 */
  }
  var dark = mode === "dark" || (mode !== "light" && matchMedia("(prefers-color-scheme: dark)").matches);
  var root = document.documentElement;
  root.setAttribute("data-theme", theme === "high-contrast" ? theme : "fieldstack");
  root.setAttribute("data-mode", dark ? "dark" : "light");
})();
