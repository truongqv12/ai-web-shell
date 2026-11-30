/**
 * Verified 2026 live DOM selectors for https://chatgpt.com/ (Chat, Projects, Models, Effort, Images, Deep Research).
 */

const CHATGPT_HOME_URL = "https://chatgpt.com/";

// Canonical model IDs matching live ChatGPT 2026 [role="menuitemradio"] entries: "6.2", "6", "GPT-5.6 Sol"
const MODEL_ALIASES = Object.freeze({
  "gpt-6.2": "6.2",
  "gpt6.2": "6.2",
  "6.2": "6.2",
  latest: "6.2",
  max: "6.2",
  "gpt-6": "6",
  gpt6: "6",
  "6": "6",
  "gpt-5.6-sol": "5.6",
  "gpt-5.6": "5.6",
  sol: "5.6",
  "5.6": "5.6",
});

const MODEL_DISPLAY_NAMES = Object.freeze({
  "6.2": "GPT-6.2",
  "6": "GPT-6",
  "5.6": "GPT-5.6 Sol",
});

// Effort slider: [data-reasoning-slider="true"] span[role="slider"] (aria-valuemin=0, aria-valuemax=2; "max" tracks dynamic aria-valuemax)
const EFFORT_SLIDER_VALUES = Object.freeze({
  instant: 0,
  low: 0,
  "0": 0,
  medium: 1,
  med: 1,
  balanced: 1,
  "1": 1,
  high: 2,
  max: 2,
  highest: 2,
  "2": 2,
});

const EFFORT_DISPLAY_NAMES = Object.freeze({
  0: "Instant",
  1: "Medium",
  2: "High",
});

// Tools inside "+" popover (button[data-testid="composer-plus-btn"] / button[aria-label="Add files and more"] -> popover menu)
const TOOL_SPECS = Object.freeze({
  chat: null,
  image: { labels: ["Create image", "Tạo hình ảnh", "Tạo ảnh"] },
  search: { labels: ["Web search", "Tìm kiếm trên web", "Tìm kiếm web"] },
  deep_research: { labels: ["Deep research", "Nghiên cứu sâu"] },
});

module.exports = {
  CHATGPT_HOME_URL,
  MODEL_ALIASES,
  MODEL_DISPLAY_NAMES,
  EFFORT_SLIDER_VALUES,
  EFFORT_DISPLAY_NAMES,
  TOOL_SPECS,
};
