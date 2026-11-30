// Only an explicit WB refusal for this supplier is safe to retry as a denied operation.
export function hiddenSupplierDenial(status,response,supplierId){
 if(status!==403||response?.success!==false)return false;
 const match=/(?:^|:\s*)request is hidden from supplier\s+(\d+):\s*permission denied(?:$|[.!])/i.exec(String(response?.error?.message||''));
 return Boolean(match&&Number(match[1])===supplierId);
}
