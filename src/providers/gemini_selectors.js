/**
 * Verified DOM selectors and in-page automation constants for https://gemini.google.com/app.
 */

const GEMINI_APP_URL = "https://gemini.google.com/app";

const MODEL_TEST_IDS = Object.freeze({
  auto: "bard-mode-option-1d44b34bcaa1c04d",
  "flash-lite": "bard-mode-option-1d44b34bcaa1c04d",
  "3.5-flash-lite": "bard-mode-option-1d44b34bcaa1c04d",
  hydrogen: "bard-mode-option-56fdd199312815e2",
  "4-hydrogen": "bard-mode-option-56fdd199312815e2",
  neon: "bard-mode-option-797f3d0293f288ad",
  "4-neon": "bard-mode-option-797f3d0293f288ad",
  argon: "bard-mode-option-797f3d0293f288ad",
  "4-argon": "bard-mode-option-797f3d0293f288ad",
  carbon: "bard-mode-option-95a4c0abcba24364",
  "4-carbon": "bard-mode-option-95a4c0abcba24364",
});

const EFFORT_LABELS = Object.freeze({
  low: ["thấp", "low"],
  medium: ["trung bình", "medium", "balanced"],
  high: ["cao", "high"],
  max: ["cao", "high", "tối đa", "max"],
  highest: ["cao", "high", "tối đa", "max"],
});

const EFFORT_MENU_LABELS = ["cấp độ tư duy", "thinking level", "reasoning effort", "thinking"];

const TOOL_SPECS = Object.freeze({
  chat: null,
  task: null,
  computer: null,
  image: { labels: ["Tạo hình ảnh", "Create image"], submenu: false },
  video: { labels: ["Tạo video", "Create video"], submenu: false },
  music: { labels: ["Tạo nhạc", "Create music"], submenu: false },
  deep_research: { labels: ["Deep Research"], submenu: true },
});

const TASK_TAB_LABELS = ["Nhiệm vụ", "Tasks", "Task"];

const CONSENT_BUTTON_TEXTS = ["Đồng ý", "Dùng thử", "Agree", "Try it"];
const START_RESEARCH_TEXTS = ["Bắt đầu nghiên cứu", "Start research"];
const APPROVAL_ALLOW_LABELS = ["cho phép", "chấp nhận", "xác nhận", "allow", "approve", "accept", "confirm", "yes, allow"];
const APPROVAL_DENY_LABELS = ["bỏ qua", "từ chối", "hủy", "không cho phép", "skip", "dismiss", "deny", "reject", "cancel", "decline"];

module.exports = {
  GEMINI_APP_URL,
  MODEL_TEST_IDS,
  EFFORT_LABELS,
  EFFORT_MENU_LABELS,
  TOOL_SPECS,
  TASK_TAB_LABELS,
  CONSENT_BUTTON_TEXTS,
  START_RESEARCH_TEXTS,
  APPROVAL_ALLOW_LABELS,
  APPROVAL_DENY_LABELS,
};
