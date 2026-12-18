/**
 * Verified DOM selectors and in-page automation constants for https://gemini.google.com/app.
 */

const GEMINI_APP_URL = "https://gemini.google.com/app";

// Prompt editor: 2026 Gemini UI uses a Lexical contenteditable; the legacy UI used Quill (.ql-editor).
const EDITOR_SELECTOR = '[data-test-id="prompt-input"], div.ql-editor';
// Chat turns: the new UI renders flat <section data-test-id="user-query|model-response"> blocks inside a single
// <article>; the legacy UI used <user-query>/<model-response> custom elements grouped in div.conversation-container.
const USER_TURN_SELECTOR = '[data-test-id="user-query"], user-query';
const MODEL_TURN_SELECTOR = '[data-test-id="model-response"], model-response';
// Rendered answer body inside a model turn (excludes the collapsed thinking-steps header and action bar).
const MODEL_BODY_SELECTOR = '[data-test-id="model-response"] [data-model-response-turn-id], model-response message-content, .model-response-text';
// A model turn that is still streaming/working (new UI marks finished turns with data-turn-status="settled").
const MODEL_TURN_BUSY_SELECTOR = '[data-test-id="model-response"][data-turn-status]:not([data-turn-status="settled"])';

// Attachment chips in the composer: new UI uses <div data-test-id="attachment-tile"> (its only <button> removes the file);
// the legacy UI used <uploader-file-preview>/<gem-media-attachment>.
const ATTACHMENT_TILE_SELECTOR = '[data-test-id="attachment-tile"], uploader-file-preview, gem-media-attachment';
const ATTACHMENT_REMOVE_SELECTOR = '[data-test-id="attachment-tile"] button, uploader-file-preview button[aria-label*="close" i], uploader-file-preview button[aria-label*="đóng" i], uploader-file-preview button[aria-label*="xóa" i], button[aria-label="đóng tệp đính kèm"], button[aria-label*="remove file" i], button[aria-label*="close attachment" i]';
// "+" button that opens the upload/tools menu (its aria-label is localized; the new UI labels it "...chọn công cụ và loại tệp tải lên").
const PLUS_MENU_BUTTON_SELECTOR = 'button[aria-label="Nội dung tải lên và công cụ"], button[aria-label*="Upload" i], button[aria-label*="tools" i], button[aria-label*="công cụ" i][aria-haspopup="menu"], button[data-test-id="local-images-files-uploader-button"]';

// Task ("Nhiệm vụ") threads: the plan-status pill and the remote-computer button only exist in Task/Computer chats.
// The 2026 UI exposes them via data-test-id; the legacy UI used the CSS classes.
const PLAN_PILL_SELECTOR = 'button[data-test-id="remy-plan-pill"], button.remy-plan-pill';
const TASK_THREAD_SELECTOR = 'button[data-test-id="remy-plan-pill"], button[data-test-id="remy-vm-command-execution-button"], button.computer-use-header-button, button.remy-plan-pill';

const MODEL_TEST_IDS = Object.freeze({
  auto: "bard-mode-option-1d44b34bcaa1c04d",
  "flash-lite": "bard-mode-option-1d44b34bcaa1c04d",
  "3.5-flash-lite": "bard-mode-option-1d44b34bcaa1c04d",
  hydrogen: "bard-mode-option-56fdd199312815e2",
  helium: "bard-mode-option-56fdd199312815e2",
  "4-helium": "bard-mode-option-56fdd199312815e2",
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
  EDITOR_SELECTOR,
  USER_TURN_SELECTOR,
  MODEL_TURN_SELECTOR,
  MODEL_BODY_SELECTOR,
  MODEL_TURN_BUSY_SELECTOR,
  ATTACHMENT_TILE_SELECTOR,
  ATTACHMENT_REMOVE_SELECTOR,
  PLUS_MENU_BUTTON_SELECTOR,
  PLAN_PILL_SELECTOR,
  TASK_THREAD_SELECTOR,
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
