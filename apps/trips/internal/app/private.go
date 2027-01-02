package app

import (
	"errors"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

// privateCategory is one kind of private detail a trip export can leave out.
type privateCategory string

const (
	catConfirmationNumbers privateCategory = "confirmation_numbers"
	catCosts               privateCategory = "costs"
	catExactAddresses      privateCategory = "exact_addresses"
	catNotes               privateCategory = "notes"
	catTodos               privateCategory = "todos"
	catPeoplesNames        privateCategory = "peoples_names"
)

// allPrivateCategories lists every category, in the order exports report them.
var allPrivateCategories = []privateCategory{
	catConfirmationNumbers,
	catCosts,
	catExactAddresses,
	catNotes,
	catTodos,
	catPeoplesNames,
}

// fieldClass classifies one stored field: a plain class or a private category.
type fieldClass string

const (
	// classContent is ordinary trip content, kept in every export.
	classContent fieldClass = "content"
	// classStructural is an id, parent id or version, kept so records stay linked.
	classStructural fieldClass = "structural"
	// classNever is not export content (timestamps, status, emails); never exported.
	classNever fieldClass = "never"
)

// exportProfile names a set of default exclusions.
type exportProfile string

const (
	profileDownload exportProfile = "download"
	profileCopy     exportProfile = "copy"
)

var (
	errUnknownProfile    = errors.New("unknown export profile")
	errUnknownCategory   = errors.New("unknown private category")
	errIncludeNotAllowed = errors.New("include is only allowed with the download profile")
	errExcludeNotAllowed = errors.New("exclude is not allowed for this profile or category")
)

func isKnownCategory(c privateCategory) bool {
	for _, k := range allPrivateCategories {
		if k == c {
			return true
		}
	}
	return false
}

// excludedCategories returns the categories a profile leaves out. include (tick back on) is download-only; exclude
// (extra leave-outs) is copy-only and may hold only peoples_names. Fail closed: an unknown profile is an error.
func excludedCategories(p exportProfile, include, exclude []privateCategory) (map[privateCategory]bool, error) {
	// Order: profile first (unknown profile wins over everything), then the profile's own rules (a disallowed option
	// wins over an unknown category), then category validation.
	out := map[privateCategory]bool{}
	switch p {
	case profileDownload:
		if len(exclude) > 0 {
			return nil, errExcludeNotAllowed
		}
		for _, c := range include {
			if !isKnownCategory(c) {
				return nil, errUnknownCategory
			}
		}
		for _, c := range allPrivateCategories {
			out[c] = true
		}
		for _, c := range include {
			delete(out, c)
		}
	case profileCopy:
		if len(include) > 0 {
			return nil, errIncludeNotAllowed
		}
		for _, c := range exclude {
			if !isKnownCategory(c) {
				return nil, errUnknownCategory
			}
		}
		for _, c := range exclude {
			if c != catPeoplesNames {
				return nil, errExcludeNotAllowed
			}
		}
		out[catConfirmationNumbers] = true
		out[catCosts] = true
		for _, c := range exclude {
			out[c] = true
		}
	default:
		return nil, errUnknownProfile
	}
	return out, nil
}

// tripStructs is the one list of trip record structs; the classified field names and the trip struct names are both
// derived from it.
var tripStructs = []any{
	db.Trip{},
	db.Item{},
	db.CustomType{},
	db.Idea{},
	db.Choice{},
	db.ChoiceOption{},
	db.Todo{},
	db.TodoAssignee{},
}

// nonTripStructs names every other struct in db/models.go with its reason.
var nonTripStructs = map[string]string{
	"Mark":           "per-person marks are actor-specific, never exported",
	"TripMember":     "membership and roles are never exported",
	"IdeaConversion": "server-side undo record, never exported",
	"PersonSetting":  "a person's own settings, not trip data",
	"Member":         "directory of known people, not trip data",
	"Destination":    "a person's own notification destinations",
	"NotifsUser":     "a person's own phone setup",
	"TodoTick":       "tick history and replay record: completion is never export content",
	"TodoSnooze":     "a person's own snooze of a to-do's reminders, actor-specific, never exported",
	"TodoReminder":   "the record of reminders sent to a person, never exported",
}

// dbFieldClasses classifies every field of the structs in tripStructs, keyed "<Struct>.<Field>".
var dbFieldClasses = map[string]fieldClass{
	"Trip.ID":        classStructural,
	"Trip.Name":      classContent,
	"Trip.StartDate": classContent,
	"Trip.EndDate":   classContent,
	"Trip.TimeZone":  classContent,
	"Trip.Status":    classNever,
	"Trip.Version":   classStructural,
	"Trip.CreatedAt": classNever,
	"Trip.UpdatedAt": classNever,

	"Item.ID":                 classStructural,
	"Item.TripID":             classStructural,
	"Item.Type":               classContent,
	"Item.CustomTypeID":       classStructural,
	"Item.Title":              classContent,
	"Item.StartDate":          classContent,
	"Item.StartTime":          classContent,
	"Item.Slot":               classContent,
	"Item.TimeZone":           classContent,
	"Item.EndDate":            classContent,
	"Item.EndTime":            classContent,
	"Item.EndTimeZone":        classContent,
	"Item.ConfirmationNumber": fieldClass(catConfirmationNumbers),
	"Item.Address":            fieldClass(catExactAddresses),
	"Item.Link":               classContent,
	"Item.Cost":               fieldClass(catCosts),
	"Item.Notes":              fieldClass(catNotes),
	"Item.Version":            classStructural,
	"Item.CreatedAt":          classNever,
	"Item.UpdatedAt":          classNever,

	"CustomType.ID":        classStructural,
	"CustomType.TripID":    classStructural,
	"CustomType.Name":      classContent,
	"CustomType.Icon":      classContent,
	"CustomType.Tint":      classContent,
	"CustomType.Version":   classStructural,
	"CustomType.CreatedAt": classNever,
	"CustomType.UpdatedAt": classNever,

	"Idea.ID":           classStructural,
	"Idea.TripID":       classStructural,
	"Idea.Type":         classContent,
	"Idea.CustomTypeID": classStructural,
	"Idea.Title":        classContent,
	"Idea.Note":         fieldClass(catNotes),
	"Idea.ItemID":       classStructural,
	"Idea.Day":          classContent,
	"Idea.AuthorEmail":  classNever,
	"Idea.Version":      classStructural,
	"Idea.CreatedAt":    classNever,
	"Idea.UpdatedAt":    classNever,

	"Choice.ID":        classStructural,
	"Choice.TripID":    classStructural,
	"Choice.Version":   classStructural,
	"Choice.CreatedAt": classNever,
	"Choice.UpdatedAt": classNever,

	"ChoiceOption.ItemID":   classStructural,
	"ChoiceOption.ChoiceID": classStructural,
	"ChoiceOption.TripID":   classStructural,

	"Todo.ID":          classStructural,
	"Todo.TripID":      classStructural,
	"Todo.ItemID":      classStructural,
	"Todo.Title":       fieldClass(catTodos),
	"Todo.StartDate":   fieldClass(catTodos),
	"Todo.DueDate":     fieldClass(catTodos),
	"Todo.Cadence":     fieldClass(catTodos),
	"Todo.CadenceDays": fieldClass(catTodos),
	"Todo.Done":        classNever,
	"Todo.DoneBy":      classNever,
	"Todo.DoneAt":      classNever,
	"Todo.Version":     classStructural,
	"Todo.CreatedAt":   classNever,
	"Todo.UpdatedAt":   classNever,

	"TodoAssignee.TodoID": classStructural,
	"TodoAssignee.TripID": classStructural,
	"TodoAssignee.Email":  classNever,
}
