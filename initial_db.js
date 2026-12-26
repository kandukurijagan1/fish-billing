// Public snapshot sanitized: live business data is stored exclusively in authenticated Supabase PostgreSQL.
var _rootGlobal = (typeof globalThis !== 'undefined') ? globalThis : ((typeof window !== 'undefined') ? window : global);
_rootGlobal.INITIAL_BOOTSTRAP_SNAPSHOT = {
  version: "1.0.0",
  generatedAt: null,
  sanitized: true,
  invoices: [],
  products: [],
  parties: [],
  settings: {
    company: {},
    bank: {},
    upiId: "",
    telegram: {
      token: "",
      chatId: "",
      botUsername: "",
      autoSend: false
    },
    security: {
      username: "",
      password: "",
      whatsappLockEnabled: true,
      whatsappPin: "",
      whatsappAutoLockMinutes: "15"
    },
    terms: "",
    authorizedUsers: []
  }
};
if (typeof module !== 'undefined' && module.exports) {
  module.exports = _rootGlobal.INITIAL_BOOTSTRAP_SNAPSHOT;
}
