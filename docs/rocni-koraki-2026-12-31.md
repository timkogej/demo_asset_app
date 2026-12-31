# Ročni koraki, 31. 12. 2026

**Najprej preberi, potem poženi.** Ukaze poganjaj enega za drugim, v tem vrstnem redu, v Supabase SQL editorju. Aplikacija jih ne izvaja.

## 1. Številčenje računov 2027

Definicij funkcij `get_next_invoice_number` in `peek_next_invoice_number` v repozitoriju ni, zato jih je treba pregledati v bazi.

```sql
SELECT pg_get_functiondef(p.oid) FROM pg_proc p
  WHERE p.proname IN ('get_next_invoice_number','peek_next_invoice_number');
```

V definiciji preveri:

- Ali `get_next_invoice_number` za leto brez vrstice v `invoice_sequences` vrstico ustvari (`INSERT ... ON CONFLICT`) in začne z 1?
- Ali katera od funkcij bere `settings.invoice_start_number` ali `settings.invoice_current_year`? Če ju, bi se leto 2027 lahko začelo s 121 namesto z 1.
- Ali se končnica `/YY` izračuna iz `p_year` in ne iz `now()` ali `CURRENT_DATE`?
- Ali `peek_next_invoice_number` res samo bere (brez `INSERT` ali `UPDATE`)?

```sql
SELECT * FROM invoice_sequences ORDER BY year;
```

```sql
SELECT invoice_start_number, invoice_current_year FROM settings WHERE id = 1;
```

Šele po branju definicije funkcije, ker ni znano, ali `peek` kaj zapiše:

```sql
SELECT * FROM peek_next_invoice_number(2027);   -- pričakovano 1/27
```

`get_next_invoice_number(2027)` ne poganjaj za preizkus: porabi številko.

## 2. Stolpec rc_manual_off (pred objavo kode)

Nekomitana koda pri vsakem shranjevanju računa zapiše `invoices.rc_manual_off`. Če stolpca ni, bo po objavi vsako shranjevanje računa javilo napako. Stolpec dodaj pred objavo. Pričakovana je ena vrstica:

```sql
SELECT column_name, data_type, column_default FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'invoices' AND column_name = 'rc_manual_off';
```

## 3. Čiščenje presledkov v nastavitvah

Ta ukaz spremeni podatke.

```sql
UPDATE settings SET bulkgate_app_id = btrim(bulkgate_app_id), n8n_webhook_url = btrim(n8n_webhook_url) WHERE id = 1;
```

## 4. Varnostne tabele (samo seznam)

```sql
SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE '%backup%';
```

## 5. n8n

- [ ] Vozlišče **Get Next Invoice Number**: preveri, ali pošilja `p_year` iz webhooka in ne trdo zapisanega leta.
- [ ] `p_year` mora biti leto iz `invoice_date`, ne polje `year`. Polje `year` je leto **obračuna**: pri obračunu za december 2026 z datumom računa 5. 1. 2027 je `year` = 2026, račun pa mora dobiti številko N/27.
- [ ] Isto leto mora n8n zapisati v `invoices.invoice_year` in uporabiti v poti do PDF.
- [ ] Gumb na Nadzorni plošči pošlje samo `month`, `year` in `triggered_by`, brez `invoice_date`. Preveri, kateri datum in katero leto n8n uporabi v tem primeru.
- [ ] Generiranje za januar 2027 zaženi čez dan, ne ob polnoči.
