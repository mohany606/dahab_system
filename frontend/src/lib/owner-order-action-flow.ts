export type OwnerOrderOperation = 'edit' | 'cancel';

export type OwnerOrderActionFlow =
  | { step: 'closed' }
  | { step: 'pin'; operation: OwnerOrderOperation }
  | {
      step: 'operation';
      operation: OwnerOrderOperation;
      authorization: string;
      invoiceNumber: string;
    };

export type OwnerOrderActionEvent =
  | { type: 'open'; operation: OwnerOrderOperation }
  | { type: 'authorized'; authorization: string }
  | { type: 'pin-closed' }
  | { type: 'operation-closed' }
  | { type: 'invoice-changed'; value: string };

export const initialOwnerOrderActionFlow: OwnerOrderActionFlow = { step: 'closed' };

export function ownerOrderActionFlowReducer(
  state: OwnerOrderActionFlow,
  event: OwnerOrderActionEvent,
): OwnerOrderActionFlow {
  switch (event.type) {
    case 'open':
      return { step: 'pin', operation: event.operation };
    case 'authorized':
      return state.step === 'pin' && event.authorization
        ? {
            step: 'operation',
            operation: state.operation,
            authorization: event.authorization,
            invoiceNumber: '',
          }
        : state;
    case 'pin-closed':
    case 'operation-closed':
      return state.step === (event.type === 'pin-closed' ? 'pin' : 'operation')
        ? initialOwnerOrderActionFlow
        : state;
    case 'invoice-changed':
      return state.step === 'operation' ? { ...state, invoiceNumber: event.value } : state;
  }
}
