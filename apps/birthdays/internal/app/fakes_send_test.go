package app

// Fake rows for the send-copies tables (migration 00009). Query fakes are added in the step that first calls each one.

// fSendBatch is one send_batches row.
type fSendBatch struct {
	ID, SenderID, RecipientID int64
	Link                      bool
}

// fSendItem is one send_batch_items row; SourceBirthdayID 0 = NULL (the source date was deleted).
type fSendItem struct {
	ID, BatchID, SourceBirthdayID, LinkGroupID int64
	Name                                       string
	Month, Day                                 int16
	Year                                       int16 // 0 = NULL
	Yearly                                     bool
	KindName                                   string
}

// fLinkCut is one link_cuts row.
type fLinkCut struct {
	GroupID, CutterID, TargetID int64
}
