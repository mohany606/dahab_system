export type PrintJobSummary = {
  id: string;
  tenant_id: string;
  order_number: string;
  bill_number?: string;
  printer_name?: string;
  station_name?: string;
  printer_id?: string;
  document_type: 'receipt' | 'kot' | 'delivery_slip';
  status: 'pending' | 'dispatching' | 'submitted' | 'failed' | 'uncertain';
  safe_to_retry: boolean;
  detail?: string;
  updated_at: string;
  review_job_id?: string | null;
};
export type RecoveryPrinter = { id: string; name: string };
