import { supabase } from './supabase';

/**
 * Ponovno izračuna status povezanega računa iz VSEH trenutnih plačil v bazi.
 * Nikoli se ne zanaša na star is_partial flag — vedno sveže iz baze.
 * Preklaplja samo med 'sent' in 'paid'; cancelled/draft računov se ne dotika
 * (v tem primeru vrne null).
 */
export async function recalculateInvoiceStatus(invoiceId: string): Promise<'paid' | 'sent' | null> {
  const { data: invoice, error: invoiceError } = await supabase
    .from('invoices')
    .select('status, total')
    .eq('id', invoiceId)
    .single();

  if (invoiceError) throw invoiceError;
  // Varnostna zaščita: cancelled/draft računov ne spreminjamo.
  if (!invoice || invoice.status === 'cancelled' || invoice.status === 'draft') {
    return null;
  }

  const { data: payments, error: paymentsError } = await supabase
    .from('payments')
    .select('amount')
    .eq('invoice_id', invoiceId);

  if (paymentsError) throw paymentsError;

  const totalPaid = (payments || []).reduce((sum, p) => sum + (p.amount ?? 0), 0);
  // Primerjava v centih, da seštevanje decimalk ne pusti računa neplačanega.
  const newStatus = Math.round(totalPaid * 100) >= Math.round(invoice.total * 100) ? 'paid' : 'sent';

  const { error: updateError } = await supabase
    .from('invoices')
    .update({ status: newStatus })
    .eq('id', invoiceId);

  if (updateError) throw updateError;
  return newStatus;
}
