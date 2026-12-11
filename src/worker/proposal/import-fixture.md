## Writing rules

- One checkable rule is one bullet.
- A rule sentence says only what should happen.
- Reasons go to the records of the section.

## 0. Terms

- R0.1 A station is a machine that runs jobs.
- R0.2 (deleted) A station is a hosted server.
- R0.5 An owner is whoever installed the App.

## 2. Queue

Jobs wait in order of arrival.

- R2.1 A job is queued once.
- R2.4 A stopped job returns to its place.

A job is described like this:

```json
{
  "repo": "acme/app",
  "issue": 7,

  "stage": "deliver"
}
```

- R2.9 (deleted) A job expires after a day.
- R2.12 A finished job is removed from the queue.

<details>
<summary>Records</summary>

- Rewrote R2.4 after the second outage: a job at the back waited too long.
- Dropped R2.9, since expiry lost work.

- Agreed R0.5 and R2.12 together,
  with the same reason.

</details>

## 7. 名稱與標點 — non-ASCII

- R7.3 The name “Nibfin” is written as it is：不翻譯。

````
```
a fence inside a fence
```
````

## Glossary

Station, queue and job.
