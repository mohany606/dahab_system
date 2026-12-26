'use client';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import type { Product } from '@/lib/types';
import {
  getPaidOrderAdjustmentMessage,
  secureEditLineUnitTotal,
  secureEditLineVariantName,
  type SecureEditLine,
  type SecurePaidOrderEditPreview,
} from '@/lib/secure-order-edit';

interface Props {
  locale: string;
  lines: SecureEditLine[];
  editError: string | null;
  saved: boolean;
  paidEditCandidate: boolean;
  originalTotal: number;
  estimatedTotal: number;
  preview: SecurePaidOrderEditPreview | null;
  uncertain: boolean;
  productSearch: string;
  products: Product[];
  saving: boolean;
  formatCurrency: (amount: number) => string;
  onQuantityChange: (key: string, quantity: number) => void;
  onNotesChange: (key: string, notes: string) => void;
  onCustomizeLine?: (line: SecureEditLine) => void;
  onRemove: (key: string) => void;
  onProductSearchChange: (value: string) => void;
  onSelectProduct: (product: Product) => void;
}

export default function SecureOrderEditEditor({
  locale,
  lines,
  editError,
  saved,
  paidEditCandidate,
  originalTotal,
  estimatedTotal,
  preview,
  uncertain,
  productSearch,
  products,
  saving,
  formatCurrency,
  onQuantityChange,
  onNotesChange,
  onCustomizeLine,
  onRemove,
  onProductSearchChange,
  onSelectProduct,
}: Props) {
  const isArabic = locale.startsWith('ar');

  return (
    <div className="space-y-3" data-testid="secure-order-edit-lines">
      {editError && (
        <p role="alert" className="text-sm font-medium text-red-600">
          {editError}
        </p>
      )}
      {saved && (
        <p role="status" className="text-sm font-medium text-green-700">
          {isArabic ? 'تم حفظ تعديل الطلب بنجاح.' : 'Order changes saved successfully.'}
        </p>
      )}
      {lines.filter((line) => !line.removed).length === 0 && (
        <p className="text-sm text-muted-foreground">
          {isArabic ? 'لا توجد منتجات نشطة في التعديل.' : 'No active products remain in this edit.'}
        </p>
      )}
      {lines.map((line) =>
        line.removed ? null : (
          <div
            key={line.key}
            className="space-y-2 rounded-lg border p-3"
            data-testid="secure-order-edit-line"
          >
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="truncate text-sm font-medium">
                  {line.name}
                  {secureEditLineVariantName(line.variantSelection) && (
                    <span className="ms-1 text-xs font-normal text-muted-foreground">
                      ({secureEditLineVariantName(line.variantSelection)})
                    </span>
                  )}
                </div>
                {line.addons.length > 0 && (
                  <div className="text-xs text-muted-foreground">
                    +{' '}
                    {line.addons
                      .map((addon) =>
                        (addon.quantity ?? 1) > 1 ? `${addon.name} ×${addon.quantity}` : addon.name,
                      )
                      .join(', ')}
                  </div>
                )}
                {line.status && (
                  <div className="text-xs text-muted-foreground">
                    {isArabic ? 'حالة المطبخ' : 'Kitchen'}: {line.status}
                    {line.status !== 'pending' &&
                      ` · ${isArabic ? 'لا يمكن تغيير المنتج أو الخيارات بعد بدء التحضير' : 'Product/options cannot change after preparation starts'}`}
                  </div>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {onCustomizeLine && (!line.status || line.status === 'pending') && (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => onCustomizeLine(line)}
                    disabled={uncertain || saving}
                    data-testid="secure-order-edit-customize"
                  >
                    {isArabic ? 'تعديل الإضافات' : 'Options'}
                  </Button>
                )}
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => onRemove(line.key)}
                  disabled={uncertain || saving}
                  data-testid="secure-order-edit-remove"
                >
                  {isArabic ? 'إزالة' : 'Remove'}
                </Button>
              </div>
            </div>
            <div className="grid grid-cols-[1fr_auto] items-end gap-2">
              <div>
                <Label>{isArabic ? 'الكمية' : 'Quantity'}</Label>
                <Input
                  type="number"
                  inputMode="decimal"
                  min="0.0001"
                  step="0.001"
                  value={line.quantity}
                  disabled={uncertain || saving}
                  onChange={(event) => onQuantityChange(line.key, Number(event.target.value))}
                  data-testid="secure-order-edit-quantity"
                />
              </div>
              <div className="pb-2 text-sm font-semibold tabular-nums">
                {formatCurrency(line.quantity * secureEditLineUnitTotal(line))}
              </div>
            </div>
            <div>
              <Label>{isArabic ? 'ملاحظات الصنف' : 'Item notes'}</Label>
              <Input
                value={line.notes ?? ''}
                maxLength={100}
                disabled={uncertain || saving}
                onChange={(event) => onNotesChange(line.key, event.target.value)}
                data-testid="secure-order-edit-notes"
              />
            </div>
          </div>
        ),
      )}

      <div className="space-y-2 border-t pt-3">
        <Label>{isArabic ? 'إضافة منتج' : 'Add product'}</Label>
        <Input
          value={productSearch}
          disabled={uncertain || saving}
          onChange={(event) => onProductSearchChange(event.target.value)}
          placeholder={isArabic ? 'ابحث عن منتج' : 'Search products'}
          data-testid="secure-order-edit-product-search"
        />
        <div className="flex max-h-32 flex-wrap gap-2 overflow-y-auto">
          {products
            .filter((product) =>
              product.name.toLowerCase().includes(productSearch.trim().toLowerCase()),
            )
            .slice(0, 30)
            .map((product) => (
              <Button
                type="button"
                size="xs"
                variant="outline"
                key={product.id}
                disabled={uncertain || saving}
                onClick={() => onSelectProduct(product)}
                data-testid="secure-order-edit-add-product"
              >
                {product.name} · {formatCurrency(product.price)}
              </Button>
            ))}
        </div>
      </div>

      {preview ? (
        <div
          className="space-y-2 border-t pt-3 text-sm"
          data-testid="secure-order-edit-financial-preview"
        >
          <div className="grid grid-cols-2 gap-2">
            <div>
              <div className="text-muted-foreground">
                {isArabic ? 'الإجمالي الأصلي' : 'Original total'}
              </div>
              <div className="font-semibold tabular-nums">
                {formatCurrency(preview.originalTotal)}
              </div>
            </div>
            <div>
              <div className="text-muted-foreground">
                {isArabic ? 'الإجمالي المحدث' : 'Updated total'}
              </div>
              <div className="font-semibold tabular-nums">
                {formatCurrency(preview.updatedTotal)}
              </div>
            </div>
          </div>
          <p className="font-semibold" role="status">
            {getPaidOrderAdjustmentMessage(
              locale,
              preview.adjustment.type,
              formatCurrency(preview.adjustment.amount),
            )}
          </p>
          {preview.adjustment.type !== 'none' && (
            <p className="text-xs text-muted-foreground">
              {isArabic
                ? 'أكد فقط بعد استلام النقد أو رده فعليًا.'
                : 'Confirm only after the cash has actually been collected or returned.'}
            </p>
          )}
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-2 border-t pt-3 text-sm">
            <div>
              <div className="text-muted-foreground">
                {isArabic ? 'الإجمالي الأصلي' : 'Original total'}
              </div>
              <div className="font-semibold tabular-nums">{formatCurrency(originalTotal)}</div>
            </div>
            {!paidEditCandidate && (
              <div>
                <div className="text-muted-foreground">
                  {isArabic ? 'الإجمالي المتوقع' : 'Estimated updated total'}
                </div>
                <div className="font-semibold tabular-nums">{formatCurrency(estimatedTotal)}</div>
              </div>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            {paidEditCandidate
              ? isArabic
                ? 'احفظ للحصول على معاينة نهائية محسوبة من الخادم قبل أي تحصيل أو رد.'
                : 'Save to get the server-calculated total before collecting or returning cash.'
              : isArabic
                ? 'الإجمالي النهائي يحسبه الخادم ويطبق الضرائب والرسوم الموجودة.'
                : 'The final total is calculated by the server using existing taxes and charges.'}
          </p>
        </>
      )}
      {uncertain && (
        <div
          className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm"
          data-testid="secure-order-edit-uncertain"
        >
          <p role="alert">
            {isArabic
              ? 'لا تعاود التحصيل أو الرد تلقائيًا. أعد البحث عن الفاتورة للتحقق من نتيجة الطلب.'
              : 'Do not repeat the collection or refund. Look up the invoice again to resolve the request outcome.'}
          </p>
        </div>
      )}
    </div>
  );
}
