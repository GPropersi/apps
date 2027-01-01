package app

// todoCadences is the set of cadences a to-do may store. It equals the todos_cadence_check list in 00007_todos.sql (a
// test compares them). The cadence is stored and sent but shown nowhere until a later step.
var todoCadences = []string{"daily", "every_few_days", "weekly"}
