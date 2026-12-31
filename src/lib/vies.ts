import { supabase } from './supabase';

export interface ViesResult {
  valid: boolean;
  // UNAVAILABLE = VIES gave no answer, which does NOT mean the number is invalid
  status: 'VALID' | 'INVALID' | 'UNAVAILABLE';
  // Raw code for display (e.g. MS_UNAVAILABLE)
  code: string;
  name?: string;
  address?: string;
}

const EU_COUNTRIES = [
  'AT', 'BE', 'BG', 'CY', 'CZ', 'DE', 'DK', 'EE', 'EL', 'ES', 'FI', 'FR', 'GR', 'HR', 'HU',
  'IE', 'IT', 'LT', 'LU', 'LV', 'MT', 'NL', 'PL', 'PT', 'RO', 'SE', 'SI', 'SK',
];

export function isEuCountry(country: string | null): boolean {
  return EU_COUNTRIES.includes((country ?? '').toUpperCase());
}

function unavailable(code: string): ViesResult {
  return { valid: false, status: 'UNAVAILABLE', code };
}

export async function checkVies(
  vatNumber: string,
  countryCode: string
): Promise<ViesResult> {
  if (!vatNumber || !countryCode) return { valid: false, status: 'INVALID', code: 'INVALID' };
  if (countryCode.toUpperCase() === 'SI') return { valid: false, status: 'INVALID', code: 'INVALID' };

  try {
    const { data: settings } = await supabase
      .from('settings')
      .select('vies_webhook_url')
      .eq('id', 1)
      .single();

    const viesUrl = settings?.vies_webhook_url;
    if (!viesUrl) return unavailable('NOT_CONFIGURED');

    const response = await fetch(viesUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        vat_number: vatNumber,
        country_code: countryCode.toUpperCase(),
      }),
      signal: AbortSignal.timeout(30000),
    });

    if (!response.ok) return unavailable(`HTTP_${response.status}`);

    const data = await response.json();
    const code = String(data.userError ?? '').trim().toUpperCase() || (data.valid === true ? 'VALID' : 'NO_STATUS');
    if (code !== 'VALID' && code !== 'INVALID') return unavailable(code);
    return {
      valid: code === 'VALID',
      status: code,
      code,
      name: data.name,
      address: data.address,
    };
  } catch {
    return unavailable('NETWORK_ERROR');
  }
}

// Determine if invoice should use Reverse Charge:
// - Client country is NOT Slovenia (SI)
// - Client is VAT payer (is_vat_payer = true)
// - VIES confirms valid EU VAT number
export function shouldUseReverseCharge(
  client: { country: string | null; is_vat_payer: boolean; tax_number: string | null },
  viesValid: boolean
): boolean {
  return (
    client.country !== 'SI' &&
    client.is_vat_payer === true &&
    client.tax_number !== null &&
    viesValid === true
  );
}
