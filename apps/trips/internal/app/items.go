package app

// typeIcons is the allow-list of icons a custom type may carry. It equals the custom_types_icon_check list in
// migration 00004 (a test reads the migration and compares).
var typeIcons = []string{"travel", "stay", "food", "activity", "rest", "explore", "star", "heart", "camera", "music",
	"bag", "sun", "mountain", "car", "boat", "bike", "gift", "flag"}

// itemTypes is every value an item's type may hold: the six built-in types and custom. It equals the items_type_check
// list in migration 00004 (a test reads the migration and compares).
var itemTypes = []string{"travel", "stay", "food", "activity", "rest", "explore", "custom"}
