import type { AutomationLimits } from '../automation/types.js';
import type { VENDOR_HOSTS } from '../workspace/wire.js';
import { judgeSupabase } from './automation-rules-supabase.js';
import { judgeVercel } from './automation-rules-vercel.js';
import type { RuleContext, VendorRequest, Verdict } from './automation-verdict.js';

/**
 * The vendors a cloud automation can reach with a key, and which of an
 * automation's keys belongs to each. A key with any other name has no rules on
 * the host, so it cannot run in the cloud.
 */

export type AutomationVendor = keyof Pick<AutomationLimits, 'supabase' | 'vercel'>;

export const VENDORS: Record<AutomationVendor, { host: (typeof VENDOR_HOSTS)[number]; keyName: string; judge(req: VendorRequest, ctx: RuleContext): Verdict }> = {
  supabase: { host: 'api.supabase.com', keyName: 'SUPABASE_ACCESS_TOKEN', judge: judgeSupabase },
  vercel: { host: 'api.vercel.com', keyName: 'VERCEL_TOKEN', judge: judgeVercel },
};

/** The key names a cloud run can use. */
export const AUTOMATION_KEY_NAMES: readonly string[] = Object.values(VENDORS).map((v) => v.keyName);

export function vendorOfKey(keyName: string): AutomationVendor | null {
  return (Object.keys(VENDORS) as AutomationVendor[]).find((v) => VENDORS[v].keyName === keyName) ?? null;
}
