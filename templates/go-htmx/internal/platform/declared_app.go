package platform

import (
	"fmt"

	"gopkg.in/yaml.v3"
)

// App is the part of app.yaml the platform helpers read: the app's name, whether it opted in to notifications and the
// fixed `notifs_id` stem of its hub app_id (never derived from the name, so a rename does not touch the hub).
type App struct {
	Name     string
	Notifs   bool
	NotifsID string
}

// DeclaredApp parses the app's embedded app.yaml. A missing `notifs` key is false and a missing `notifs_id` is the
// empty string (NotifsAppID refuses it). An unparsable file is an error; callers fail closed (notifs false) and log it.
func DeclaredApp(appYAML []byte) (App, error) {
	var doc struct {
		Name     string `yaml:"name"`
		Notifs   bool   `yaml:"notifs"`
		NotifsID string `yaml:"notifs_id"`
	}
	if err := yaml.Unmarshal(appYAML, &doc); err != nil {
		return App{}, fmt.Errorf("platform: app.yaml is not valid: %w", err)
	}
	return App{Name: doc.Name, Notifs: doc.Notifs, NotifsID: doc.NotifsID}, nil
}
