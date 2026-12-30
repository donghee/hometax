import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import * as fs from 'fs';
import * as readline from 'readline';
import { execFileSync } from 'child_process';
import { program, Option } from 'commander';
import type { Dialog, Locator, Page } from 'playwright';
import { byIdSuffix } from './hometax_common.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

interface Recipient {
  name: string;
  ceo: string;
  address: string;
  businessType: string;
  businessItem: string;
  email1: string;
  email2?: string;
}

interface Item {
  name: string;
  qty: number;
  price: number;
}

export interface Invoice {
  bizNo: string; // isPerson이면 주민등록번호 13자리
  isPerson: boolean;
  recipient: Recipient;
  items: Item[];
  issueMonth: string;
  issueDay: string;
  issueDateStr: string;
  receipt: '청구' | '영수';
  vatIncluded: boolean; // true면 품목 단가가 부가세 포함 금액
  autoYes: boolean;
}

// 개인 수신자의 주민등록번호를 읽는다. 셸 기록과 프로세스 목록에 남지 않도록 명령 인자로는 받지 않는다.
const readResidentNo = (person: string): string => {
  const entry = `hometax/rrn/${person}`;
  let raw = process.env.HOMETAX_RRN;
  if (!raw) {
    try {
      raw = execFileSync('pass', ['show', entry], { stdio: ['inherit', 'pipe', 'ignore'] }).toString().split('\n')[0];
    } catch {
      console.error(`오류: 주민등록번호를 찾을 수 없습니다. 환경변수 HOMETAX_RRN을 설정하거나 "pass insert ${entry}"로 저장하세요.`);
      process.exit(1);
    }
  }
  const residentNo = raw.replace(/[\s-]/g, '');
  if (!/^\d{13}$/.test(residentNo)) {
    console.error('오류: 주민등록번호는 숫자 13자리여야 합니다.');
    process.exit(1);
  }
  return residentNo;
};

export const parseInvoiceCli = (cli: { name: string; description: string; yesDescription: string; notice?: string }): Invoice => {
  const recipients: Record<string, Recipient> = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'recipients.json'), 'utf-8')
  );
  const now = new Date();
  const lastMonth = now.getMonth().toString();
  const prevMonthEnd = new Date(now.getFullYear(), now.getMonth(), 0);
  const prevMonthEndStr = `${prevMonthEnd.getFullYear()}-${String(prevMonthEnd.getMonth() + 1).padStart(2, '0')}-${prevMonthEnd.getDate()}`;
  const thisMonth15Str = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-15`;
  const script = `${cli.name}.ts`;

  program
    .name(cli.name)
    .description(cli.description)
    .argument('[bizNo]', '수신자 사업자번호', '1498100925')
    .argument('[items...]', '품목 목록 (형식: 품목명:수량:단가)')
    .option('-f, --file <path>', '품목 JSON 파일 경로 ([{"name":"...", "qty":1, "price":5000}])')
    .option('-d, --date <YYYY-MM-DD>', '작성일자 (기본값: 오늘)')
    .addOption(new Option('-r, --receipt <구분>', '이 금액을 청구/영수 함').choices(['청구', '영수']).default('청구'))
    .option('-p, --person <성명>', '개인에게 주민등록번호로 발급 (사업자번호 인자는 생략, 번호는 HOMETAX_RRN 또는 pass hometax/rrn/<성명>에서 읽음)')
    .option('-e, --email <이메일>', '--person 수신자의 이메일 (생략하면 홈택스가 자동으로 채운 값을 그대로 둠)')
    .option('--vat-included', '단가를 부가세 포함 금액으로 보고 공급가액·세액을 홈택스 자동계산 팝업으로 나눔')
    .option('-y, --yes', cli.yesDescription)
    .addHelpText('after', `
예시:
  $ npx tsx ${script} 1498100925 "F450 드론:1:5000" "배터리:2:2000"
  $ npx tsx ${script} 1078641704 "${lastMonth}월 유지보수지급액:1:250000" --date ${prevMonthEndStr}
  $ npx tsx ${script} 2108701441 "용역비:1:500000" --date ${thisMonth15Str}
  $ npx tsx ${script} 8788102093 "PCB 자문회의 (${lastMonth}월분):11.5:150000"
  $ npx tsx ${script} 1498100925 --file items.json
  $ npx tsx ${script} 1078641704 "용역비:1:500000" --receipt 영수
  $ npx tsx ${script} 1078641704 "용역비:1:550000" --vat-included
  $ npx tsx ${script} --person 홍길동 "용역비:1:550000" --vat-included

등록된 수신자:
${Object.entries(recipients).map(([k, v]) => `  ${k}  ${v.name} (${v.ceo})`).join('\n')}
${cli.notice ? `\n${cli.notice}\n` : ''}`)
    .parse();

  const opts = program.opts();
  const isPerson = opts.person !== undefined;
  const person = (opts.person ?? '').trim();
  if (isPerson && !person) {
    console.error('오류: --person에 성명을 입력하세요.');
    process.exit(1);
  }
  if (opts.email !== undefined && (!isPerson || !/^[^@\s]+@[^@\s]+$/.test(opts.email))) {
    console.error('오류: --email은 --person과 함께 "아이디@도메인" 형식으로 입력하세요.');
    process.exit(1);
  }
  const itemArgs = isPerson ? program.args : program.args.slice(1);
  const bizNo = isPerson ? readResidentNo(person) : program.args[0] ?? '1498100925';

  const recipient: Recipient | undefined = isPerson
    ? { name: '', ceo: person, address: '', businessType: '', businessItem: '', email1: opts.email ?? '' }
    : recipients[bizNo];
  if (!recipient) {
    console.error(`오류: 등록되지 않은 사업자번호 "${bizNo}"`);
    console.error('등록된 번호:', Object.keys(recipients).join(', '));
    process.exit(1);
  }

  let items: Item[];
  if (opts.file) {
    items = JSON.parse(fs.readFileSync(opts.file, 'utf-8'));
  } else if (itemArgs.length > 0) {
    items = itemArgs.map((a: string) => {
      const parts = a.split(':');
      if (parts.length !== 3) {
        console.error(`오류: 품목 형식이 잘못되었습니다 "${a}"`);
        console.error('올바른 형식: 품목명:수량:단가  (예: "F450 드론:1:5000")');
        process.exit(1);
      }
      const [name, qty, price] = parts;
      return { name, qty: Number(qty), price: Number(price) };
    });
  } else {
    console.error('오류: 품목을 입력하세요. (인자 또는 --file 옵션)');
    program.help();
  }

  const vatIncluded = opts.vatIncluded === true;
  const badItem = vatIncluded && items!.find((item) => !Number.isInteger(item.qty * item.price));
  if (badItem) {
    console.error(`오류: 부가세 포함 합계(수량×단가)가 원 단위로 떨어지지 않습니다 "${badItem.name}"`);
    process.exit(1);
  }

  const issueDate = parseIssueDate(opts.date, now);
  const pad = (n: number) => String(n).padStart(2, '0');
  const issueDateStr = `${issueDate.getFullYear()}-${pad(issueDate.getMonth() + 1)}-${pad(issueDate.getDate())}`;

  return {
    bizNo,
    isPerson,
    recipient,
    items: items!,
    issueMonth: pad(issueDate.getMonth() + 1),
    issueDay: pad(issueDate.getDate()),
    issueDateStr,
    receipt: opts.receipt,
    vatIncluded,
    autoYes: opts.yes === true,
  };
};

// "YYYY-MM-DD"를 받아 실제로 존재하는 날짜인지 확인한다.
const parseIssueDate = (value: string | undefined, now: Date): Date => {
  if (!value) return new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) {
    console.error(`오류: 작성일자 형식이 잘못되었습니다 "${value}" (YYYY-MM-DD)`);
    process.exit(1);
  }
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(y, m - 1, d);
  if (date.getFullYear() !== y || date.getMonth() !== m - 1 || date.getDate() !== d) {
    console.error(`오류: 존재하지 않는 날짜입니다 "${value}"`);
    process.exit(1);
  }
  return date;
};

// 부가세 포함 금액을 공급가액과 세액으로 나눈다(홈택스 자동계산 팝업과 같은 결과).
const splitVat = (total: number) => {
  const supply = Math.round((total * 10) / 11);
  return { supply, tax: total - supply, total };
};

const invoiceTotals = ({ items, vatIncluded }: Invoice) => {
  if (vatIncluded) {
    // 홈택스는 품목별로 나눈 값을 합산하므로 합계를 한 번에 나누면 1원 단위로 어긋날 수 있다.
    const rows = items.map((item) => splitVat(item.qty * item.price));
    const sum = (key: 'supply' | 'tax' | 'total') => rows.reduce((acc, row) => acc + row[key], 0);
    return { supply: sum('supply'), tax: sum('tax'), total: sum('total') };
  }
  const supply = items.reduce((sum, item) => sum + item.qty * item.price, 0);
  const tax = Math.floor(supply * 0.1);
  return { supply, tax, total: supply + tax };
};

// 발급 목록의 한 행이 이 세금계산서(오늘 발급, 같은 수신자·작성일자·첫 품목·합계금액)인지 판단한다.
export const matchesInvoice = (row: Record<string, string>, inv: Invoice): boolean => {
  const digits = (s = '') => s.replace(/\D/g, '');
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  return (
    digits(row['공급받는자등록번호(종사업장 번호)']).startsWith(inv.bizNo) &&
    row['작성일자'] === inv.issueDateStr &&
    row['발급일자'] === today &&
    (row['품목명'] ?? '').startsWith(inv.items[0].name) &&
    digits(row['합계금액']) === String(invoiceTotals(inv).total)
  );
};

export const savePreviewScreenshot = async (page: Page): Promise<string> => {
  const shot = path.join(os.tmpdir(), 'hometax_invoice_preview.png');
  await page.screenshot({ path: shot, fullPage: true });
  return shot;
};

export const printInvoiceSummary = (inv: Invoice) => {
  const { recipient, bizNo, items } = inv;
  console.log('\n# 세금계산서 발급 내용 확인\n');
  if (inv.isPerson) {
    console.log(`수신자: ${recipient.ceo} (개인, ${bizNo.slice(0, 6)}-*******)`);
    console.log(`이메일: ${recipient.email1 || '(홈택스 자동 입력값 사용)'}`);
  } else {
    console.log(`수신자: ${recipient.name} (${bizNo})`);
    console.log(`대  표: ${recipient.ceo}`);
    console.log(`주  소: ${recipient.address}`);
    console.log(`이메일: ${recipient.email1}${recipient.email2 ? ', ' + recipient.email2 : ''}`);
  }
  console.log(`\n작성일: ${inv.issueDateStr}`);
  console.log(`구  분: 이 금액을 ${inv.receipt} 함`);
  console.log(`\n품  목:${inv.vatIncluded ? ' (단가·금액은 부가세 포함)' : ''}`);
  for (const item of items) {
    console.log(`  ${item.name}  수량: ${item.qty}  단가: ${item.price.toLocaleString()}원  금액: ${(item.qty * item.price).toLocaleString()}원`);
  }
  const { supply, tax, total } = invoiceTotals(inv);
  console.log(`\n  공급가액: ${supply.toLocaleString()}원  세액: ${tax.toLocaleString()}원  합계: ${total.toLocaleString()}원`);
};

export const confirm = async (question: string, autoYes: boolean): Promise<boolean> => {
  if (autoYes) {
    console.log(`${question} (y/N) y`);
    return true;
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise<string>((resolve) => rl.question(`${question} (y/N) `, resolve));
  rl.close();
  return answer.trim().toLowerCase() === 'y';
};

// 품목 행의 합계 '계산' 버튼으로 '공급가액, 세액 자동계산' 팝업을 열어, 부가세 포함 합계를 공급가액과 세액으로 나눠 입력한다.
const fillVatIncludedAmount = async (page: Page, row: number, total: number) => {
  await page.getByTitle(`${row}행 계산`, { exact: true }).click();
  const popup = page.locator('.w2popup_window:visible', { hasText: '세액 자동계산' });
  await popup.waitFor({ state: 'visible' });
  const amount = async (box: Locator) => Number((await box.inputValue()).replace(/\D/g, ''));

  // 팝업은 열린 직후 0으로 초기화되므로, 그 전에 넣은 값이 지워지지 않도록 잠시 기다린다.
  await page.waitForTimeout(800);
  await byIdSuffix(page, 'calTxAmtSplCftPop_wframe_edtSumAmt').fill(String(total));
  await popup.getByRole('button', { name: '계산', exact: true }).click();
  await page.waitForTimeout(500);
  const supply = await amount(byIdSuffix(page, 'calTxAmtSplCftPop_wframe_edtSplCft'));
  const tax = await amount(byIdSuffix(page, 'calTxAmtSplCftPop_wframe_edtTxAmt'));
  const expected = splitVat(total);
  if (supply !== expected.supply || tax !== expected.tax) {
    throw new Error(`${row}행 자동계산 결과가 예상과 다릅니다: 공급가액 ${supply}, 세액 ${tax} (예상 ${expected.supply}, ${expected.tax})`);
  }
  await popup.getByRole('button', { name: '확인', exact: true }).click();
  await popup.waitFor({ state: 'hidden' });

  const rowSupply = await amount(page.getByTitle(`${row}행 공급가액`, { exact: true }));
  const rowTax = await amount(page.getByTitle(`${row}행 세액`, { exact: true }));
  if (rowSupply !== supply || rowTax !== tax) {
    throw new Error(`${row}행에 자동계산 결과가 반영되지 않았습니다: 공급가액 ${rowSupply}, 세액 ${rowTax}`);
  }
  console.log(`${row}행 자동계산: 합계 ${total.toLocaleString()} = 공급가액 ${supply.toLocaleString()} + 세액 ${tax.toLocaleString()}`);
};

// 공급받는자 구분을 '주민(외국인)등록번호'로 바꾸고 개인 수신자를 입력한다.
const fillPersonRecipient = async (page: Page, inv: Invoice) => {
  const { recipient, bizNo } = inv;
  // 번호 확인 때 뜨는 안내창과, 뜰 수 있는 서식 변경 확인창을 수락한다(리스너가 없으면 Playwright가 취소로 닫는다).
  const accept = (dialog: Dialog) => dialog.accept().catch(() => {});
  page.on('dialog', accept);
  try {
    await page.locator('label[for$="rdoDmnrBsnoClCdTop_input_1"]').click();
    // 구분 옆의 '선택'을 눌러야 서식이 주민등록번호용으로 바뀐다.
    await byIdSuffix(page, 'btnDmnrClsfCdTop').click();
    const front = byIdSuffix(page, 'edtDmnrResno1Top');
    const back = byIdSuffix(page, 'edtDmnrResno2Top');
    await front.waitFor({ state: 'visible' });
    await page.waitForTimeout(1000);
    await front.fill(bizNo.slice(0, 6));
    await back.fill(bizNo.slice(6));
    await byIdSuffix(page, 'btnDmnrResnoCnfrTop').click();
    await page.waitForTimeout(2000); // 이전 거래가 있으면 홈택스가 이메일 등을 채운다.
    if (await front.inputValue() + await back.inputValue() !== bizNo) {
      throw new Error('주민등록번호가 입력되지 않았습니다. 번호를 확인하세요.');
    }
  } finally {
    page.off('dialog', accept);
  }
  await byIdSuffix(page, 'edtDmnrFnmTop').fill(recipient.ceo);
  if (recipient.email1) {
    const [id, domain] = recipient.email1.split('@');
    await byIdSuffix(page, 'edtDmnrMchrgEmlIdTop').fill(id);
    await byIdSuffix(page, 'edtDmnrMchrgEmlDmanTop').fill(domain);
  }
  const email = [
    await byIdSuffix(page, 'edtDmnrMchrgEmlIdTop').inputValue(),
    await byIdSuffix(page, 'edtDmnrMchrgEmlDmanTop').inputValue(),
  ];
  console.log(email.every(Boolean) ? `받는 이메일: ${email.join('@')}` : '경고: 받는 이메일이 비어 있습니다. 필요하면 --email로 지정하세요.');
};

// 등록된 사업자(recipients.json)를 공급받는자로 입력한다.
const fillBusinessRecipient = async (page: Page, inv: Invoice) => {
  const { recipient, bizNo } = inv;
  console.log(`Filling out recipient form for ${recipient.name} (${bizNo})...`);
  await page.getByRole('textbox', { name: '등록번호' }).fill(bizNo);
  await page.getByRole('button', { name: '확인' }).click();
  await page.waitForTimeout(1000);

  // 종사업장이 여러 개인 사업자는 '종사업장 선택' 팝업이 뜬다. 본점(일련번호 0000)을 선택한다.
  const branchPopup = page.locator('.w2popup_window:visible', { hasText: '종사업장 선택' });
  if (await branchPopup.isVisible().catch(() => false)) {
    console.log('종사업장 선택 팝업: 본점(0000) 선택');
    await branchPopup.locator('tr', { hasText: '0000 ' }).first().locator('label.w2radio_label').first().click();
    await page.waitForTimeout(500);
    const confirmBtn = branchPopup.getByRole('button', { name: /^(확인|선택)$/ }).first();
    if (await confirmBtn.isVisible().catch(() => false)) await confirmBtn.click();
    await page.waitForTimeout(1000);
  }

  await byIdSuffix(page, 'edtDmnrTnmNmTop').fill(recipient.name);
  await byIdSuffix(page, 'edtDmnrRprsFnmTop').fill(recipient.ceo);
  await page.getByTitle('사업장주소입력').fill(recipient.address);
  await page.getByTitle('업태입력', { exact: true }).fill(recipient.businessType);
  await byIdSuffix(page, 'edtDmnrItmNmTop').fill(recipient.businessItem);

  const [email1Id, email1Domain] = recipient.email1.split('@');
  await byIdSuffix(page, 'edtDmnrMchrgEmlIdTop').fill(email1Id);
  await byIdSuffix(page, 'edtDmnrMchrgEmlDmanTop').fill(email1Domain);

  if (recipient.email2) {
    const [email2Id, email2Domain] = recipient.email2.split('@');
    await byIdSuffix(page, 'edtDmnrSchrgEmlIdTop').fill(email2Id);
    await byIdSuffix(page, 'edtDmnrSchrgEmlDmanTop').fill(email2Domain);
  }
};

// 건별발급 화면으로 이동해 수신자·작성일자·품목을 입력하고 '발급미리보기'를 연다.
export const fillInvoiceForm = async (page: Page, inv: Invoice) => {
  const { items } = inv;

  console.log('Navigating to 전자(세금)계산서 건별발급...');
  await page.getByRole('link', { name: '계산서·영수증·카드' }).click();
  await page.getByRole('link', { name: '전자(세금)계산서 건별발급', exact: true }).click();
  await page.waitForLoadState('load');
  await page.waitForTimeout(2000);

  if (inv.isPerson) {
    console.log(`Filling out recipient form for ${inv.recipient.ceo} (개인)...`);
    await fillPersonRecipient(page, inv);
  } else {
    await fillBusinessRecipient(page, inv);
  }

  // 캘린더의 '오늘' 버튼은 항상 오늘 날짜로만 설정되어 --date가 반영되지 않으므로 직접 입력한다.
  await page.getByPlaceholder('yyyy-mm-dd').fill(inv.issueDateStr);
  await page.getByPlaceholder('yyyy-mm-dd').press('Tab');

  for (let i = 0; i < items.length; i++) {
    const row = i + 1;
    const item = items[i];
    // '월'은 보통 작성일자에서 자동 입력되지만, 입력 가능한 경우엔 명시적으로 맞춘다.
    const monthBox = page.getByRole('textbox', { name: `${row}행 월` });
    if (await monthBox.isEditable({ timeout: 1000 }).catch(() => false)) {
      await monthBox.fill(inv.issueMonth);
    }
    await page.getByRole('textbox', { name: `${row}행 일` }).fill(inv.issueDay);
    await page.getByRole('textbox', { name: `${row}행 품목` }).fill(item.name);
    await page.getByRole('textbox', { name: `${row}행 수량` }).fill(String(item.qty));
    if (inv.vatIncluded) {
      // 단가 칸은 공급가액 기준이다. 수량으로 나누어떨어질 때만 채우고, 아니면 비워 둔다.
      const total = item.qty * item.price;
      const unitPrice = splitVat(total).supply / item.qty;
      if (Number.isInteger(unitPrice)) {
        await page.getByRole('textbox', { name: `${row}행 단가` }).fill(String(unitPrice));
      }
      await fillVatIncludedAmount(page, row, total);
    } else {
      await page.getByRole('textbox', { name: `${row}행 단가` }).fill(String(item.price));
    }
  }

  // 화면 하단 '이 금액을 (청구 / 영수) 함'. 기본값은 청구지만 명시적으로 선택하고 확인한다.
  const receiptIdx = inv.receipt === '영수' ? 1 : 0;
  await page.locator(`label[for$="rdoRecApeClCdTop_input_${receiptIdx}"]`).click();
  if (!await page.locator(`[id$="rdoRecApeClCdTop_input_${receiptIdx}"]`).isChecked()) {
    throw new Error(`'${inv.receipt}' 선택에 실패했습니다.`);
  }

  console.log('Opening 발급미리보기...');
  await page.getByRole('button', { name: '발급미리보기' }).click();
};
