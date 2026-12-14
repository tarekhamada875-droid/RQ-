-- 0007_credit_request_rejection_reason
-- The delegate's rejected-credit-request badge previously showed "rejected"
-- with no explanation. The admin now leaves a short reason at reject time;
-- it rides on the same row and flows to the delegate's request list.
ALTER TABLE credit_requests ADD COLUMN rejectionReason TEXT;
