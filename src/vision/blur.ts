/** Blur password inputs and every field the vault filled (tagged data-penny-secret) while a screenshot is taken. */
export const BLUR_ON = "(() => { const s = document.createElement('style'); s.id = 'penny-blur'; s.textContent = 'input[type=password], [data-penny-secret] { filter: blur(8px) !important; }'; document.head.appendChild(s); })()";
export const BLUR_OFF = "document.getElementById('penny-blur')?.remove()";
