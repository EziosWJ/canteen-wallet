type MiniProgramBridge = {
  getEnv?: (callback: (result: { miniprogram?: boolean }) => void) => void;
  navigateTo?: (options: { url: string }) => void;
};

/** Hidden staff entrance: tapping the brand mark inside the WeChat mini
 * program web-view opens the native phone verification page. In a normal
 * browser, or in WeChat's ordinary browser, this does nothing. */
export function openMiniProgramVerify(): void {
  const bridge = (window as unknown as { wx?: { miniProgram?: MiniProgramBridge } }).wx?.miniProgram;
  if (!bridge?.navigateTo) return;
  const open = () => { bridge.navigateTo?.({ url: '/pages/verify/verify' }); };
  if (bridge.getEnv) {
    bridge.getEnv(result => { if (result.miniprogram) open(); });
    return;
  }
  if ((window as unknown as { __wxjs_environment?: string }).__wxjs_environment === 'miniprogram') open();
}
