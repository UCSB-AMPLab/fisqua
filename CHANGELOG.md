# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.12.0] - 2026-12-27

### Added

- **Tasks.** In a workspace with collaborative cataloguing, work is now given out as tasks. A task covers one piece of work on one record, such as dividing a volume into entries, describing an entry or settling a doubtful reading. An admin or a project's Lead assigns it, or a Cataloguer or Reviewer takes it from a project's backlog. When it is submitted, another person approves it or sends it back with a note, unless whoever did it may approve that kind of work without review.
- **Standings.** Each person has one standing in a workspace. Volunteers see only the tasks given to them, and their work is always reviewed. Cataloguers take tasks from a backlog, and their work is reviewed too. Reviewers also review the work of others, and most of their own needs no review. A cataloguing admin sets the standing on the Team page or on the person's page, and nobody can set their own. Each change is recorded in the person's access history. Staff who work in a workspace through its federation are Cataloguers unless an admin decides otherwise.
- **Volunteers.** Where an operator has turned on volunteers for a workspace, its admins can now give them tasks. Volunteers can segment volumes, describe entries, review captures, and answer queries, possible duplicates and splits. They see My work, their settings and the records of their own tasks, and nothing else.
- **My work, To review and the Work board.** My work lists your tasks: those to do, those in progress and those waiting for review. To review lists the work you can review, starting with the tasks that name you as reviewer. The Work board shows the tasks you can see, by state, across all your workspaces. Home links to the three, with the number of tasks in each.
- **A project's Backlog.** The Backlog tab of a project lists the tasks nobody has been given yet. Leads and admins create tasks there, for a volume or for several of its entries at once, and assign them one by one or together. They can also name a reviewer. Cataloguers and Reviewers who belong to the project can take a task themselves.
- **Queries.** When a passage in a record is hard to read, or a name is written in several ways, you can select the text and choose "Raise a query". You can mark the place on the image, add your own reading and recommend an answer. Fisqua files the query as a task in the project you choose, and whoever takes it sees the passage beside the image and proposes a ruling. Once the ruling is approved, it is kept with the query; approving it does not change the record. Queries can be raised on descriptions, people and places. A volunteer can raise one only on the records of their own tasks.
- **`fisqua queries file`.** With this command, an operator files a list of reading queries in a project's backlog. It writes nothing without `--apply`.
- **Splitting a record as a task.** From the page of a person or place, you can make a task to split a record that brings together two people or two places. The split is applied when someone who administers authorities approves it, or a steward if the federation shares the record.
- **Proposing people and places.** In a federation whose workspaces share their people and places, only its stewards can create or change a shared record. Others can now propose a new one while they edit a description, or a change to an existing one, and cite the description that supports it. A steward approves the proposal, edits it first, sends it back or declines it with a reason. The person who made the proposal is told of the answer in the email digest.
- **People and places on entries.** Whoever describes an entry can now link people and places to it, each with a role and how certain the link is, or propose one that has no record yet. When a description is created from the entry, Fisqua copies the links to it.
- **Related descriptions.** You can link two descriptions of the same workspace as related, from the editor of either one, under ISAD(G), DACS and RAD. The link is shown on both. In a descriptions change file, an operator can use `add-description-link` and `drop-description-link`. When you publish, the links are written to a new file, `description_links.json`.
- **Locating a place.** To locate a new place, you move the map until the pin is on it, and you can give a radius of uncertainty in kilometers. If the coordinates are not known, you describe in words where the place is.
- **Reporting pages that were never captured.** In capture QC, you can now mark a page of an opening as missing, or request openings that were never captured. The request is sent to the Captua scanning station with the rest of the review. The station needs a version of Captua that supports these requests.
- **Pronouns.** In My settings you can choose the pronouns Fisqua shows beside your name. In Spanish they also decide the form of words such as Revisora, Revisor or Revisore. If you choose none, Fisqua uses the combined form, Revisor/a.
- **Deploying with migrations.** `npm run deploy -- --apply-migrations` applies the pending database migrations and then deploys. In the meantime Fisqua starts no preservation work and records no results, so that nothing is written halfway through the change. If the deploy stops partway, `--resume-held` finishes it.
- **Retakes on published volumes.** When you split a volume into entries, you can flag a page that needs a new image. A workspace admin can now act on that request from Retakes, even after the volume has been processed and published. If the volume was captured with a Captua scanning station, the admin sends the request to the station. Otherwise, Fisqua shows the command an operator runs to register the new image. The new image goes through capture QC and processing, and takes the flagged page's place once the volume is published again. The volume's IIIF manifest keeps its address. Fisqua sends at most 40 requests of a volume at a time, and one missing page at each place; the others wait until the volume is published again.
- **Published page pairs stay in their volume.** Once a volume is published, Fisqua refuses a delivery that lacks one of its published pages or has its published page pairs in another order. In capture QC, a published page pair can be rejected for retake, but it cannot be excluded or have a published page marked as missing. A page pair whose retake was requested from the station cannot be approved, and its decision cannot be cleared, until the station delivers the volume again.
- **Inserting a missing page.** For a page that was never captured, the admin chooses where it goes and which entry it joins. When the volume is published again, Fisqua inserts the page and moves the later pages, the entries, the page text and the image references in open queries with it. If the entry chosen was changed in the meantime, the page goes to the entry that covers that place; if there is none, Fisqua leaves the page outside any entry and asks the admin to choose again.
- **Withdrawing a request.** An admin can close a request without a new image. If the station has not yet received it, Fisqua takes it back.
- **`fisqua capture retake`.** With this command, an operator registers a new image for a request on a volume that no station handed over. It writes nothing without `--apply`.
- **Processing captured volumes from Volumes.** A federation steward can process approved volumes from Digitization → Volumes, one at a time or several together. Each volume shows where it is: processing, pages to check, to process again, waiting for the sample, ready to publish or published. If a volume cannot be processed or published, the page says why, and from what time it can be published. Large selections are processed in parts, and the page says which volumes were left for a second request.
- **Checking processed pages.** Before a volume is published, a person looks at its pages beside the original capture. Fisqua files a task for each check, which a steward or a capture admin can give to a member of staff. The person answers for each flagged page: it is fine, its full image has to be kept, a new capture is needed, or it is accepted with its defect recorded. They can answer for any other page too, and confirm that they looked at them all. When a volume is processed again, only the pages that changed are checked. A check finished by a Cataloguer waits for review: whoever may review it opens it from their task and approves it there. The volume does not wait for that approval.
- **Collections.** On the new Digitization → Collections page, a steward sets how volumes are processed: bound volumes or flat sheets, on a dark or a light background. The settings belong to a level of the archive and apply to every captured volume below it, unless a nearer level has its own. New settings are tried on a sample of up to 16 volumes, and nothing processed with them is published until a steward passes the sample. If a description is moved to another part of the archive, its volumes take the settings that apply there.
- **New captures before publication.** From the page check, you can ask for a new capture of a page of a volume that has not been published. The volume is sent back to the scanning station, and the request is listed on Retakes, where an admin can withdraw it. Until the new capture arrives or the request is taken back, the page pair cannot be approved in capture QC. If other pages were excluded or turned while the volume was in capture QC, the volume is processed again after the request is withdrawn.
- **The page of a volume.** Each volume a Captua scanning station has handed over now has its own page, which you open from its title on Volumes. It says whether the images are published and whether the description is, shows the pages, and lists what has happened to the volume: deliveries, capture QC, processing, page checks, new captures and publications. You can open each page beside its original photograph.
- **Changing a published volume.** From the page of a published volume, a federation steward can ask for a new capture of a page, keep its full image, or crop it again if its full image was kept. The changes are kept until the steward sends or discards them, and are sent together. The volume is then sent back to the scanning station or processed again, and its pages are checked before it is published. Until then, readers see the version already published. A volume processed with older settings can be processed again from the same page.
- **Restricted volumes.** A steward can mark a volume as restricted. Fisqua then refuses to process or publish it.
- **Publishing several volumes.** Stewards can publish the volumes they select on Volumes, after a confirmation, and see the result for each one.
- **The published manifest in the status answer.** When a Captua scanning station asks about a volume, Fisqua now also tells it which of its manifests the published volume came from (`publishedManifestId`). The value stays the same while a newer manifest is under review.
- **The history of a record.** Descriptions, repositories, entities and places now have a History page, linked from the top of the record. It lists everything that has been done to the record, newest first: edits with the old and new value of each field, links added and removed, changes made by an import or when one was reverted, merges and splits, and the tasks that covered it. The message of a run that applied or reverted a name form is shown only to those who can open its page. Each entry names who did it, when, and who reviewed it. Links between a description and a person or place are listed in the histories of both. When a field that holds a list is changed, the entry gives the items removed and added. On an entity or place that several workspaces share, a note written outside a task is shown only to stewards and, when an import wrote it, to the workspace that ran the import. For entities and places, the page replaces the earlier list of merges and splits.
- **Volume board.** Under Collaborative cataloguing, the Volume board lists the volumes of the workspace that have been captured, processed, preserved or catalogued, one per row. For each one you see how far it is in capture, processing, preservation, cataloguing and export, what needs attention (a failed step, an overdue check, a restriction), and its open tasks. You can search by title or code and filter by project, by module and by open tasks. Admins see every volume; everyone else sees those of their projects. Volunteers do not have the board.
- **Comments on records.** Descriptions, repositories, entities and places now have a Comments page, linked from the top of the record with the number of open threads. The staff who work on a record can start a thread, reply, mark it as resolved and reopen it; a reply to a resolved thread reopens it. You can edit and delete your own comments, and an admin can delete anyone's. Comments are never published. On an entity or place that several workspaces share, a thread can be read only by the workspace that started it and by the federation's stewards. When someone replies in a thread you have written in, you are told in the email digest. The record's history lists when each thread was started and resolved.
- **Open threads.** Under Collaborative cataloguing, Open threads lists the comment threads of the workspace that nobody has resolved yet, with the latest activity first. You can filter them by type of record.
- **Turning a thread into a task.** An admin can turn an open comment thread into a task, "Follow-up on a comment", and give it to someone who works on the record or leave it in the backlog. An instruction written with it is added to the thread as a reply. On the task's page you see the record and the thread, and whoever does the task writes there what was done. Once the task is finished, and approved if it needs review, Fisqua marks the thread as resolved. If the task is withdrawn, the thread stays open. While the task is open, nobody can resolve or delete the thread.
- **Headings from a subject index.** The headings of a subject index that await an answer are now tasks, "Heading from a subject index". On the task's page you see the heading, what the index says of it, the manuscript it cites, records with a similar name and the descriptions that mention it. You then choose one of four answers: create a record, with the same form and the same checks as any new record; link the manuscript to a record that already exists; keep the heading as a topic, which creates no record; or say why it is not needed. An outside match suggested for the heading can be saved with the new record. Someone who administers authorities approves the answer, unless they did the task themselves. If the workspaces of a federation share their records, a steward approves each new record. Volunteers are not given these tasks.
- **Comments on tasks.** On the tasks for headings and for possible duplicates, everyone who can open the task can now write comments and read those of others. You can edit and delete your own, and an admin of authorities can delete anyone's. Whoever does the task, its reviewer and the people who have already commented are told of a new comment in the email digest. When the task is closed, its comments can still be read.
- **Changing who reviews a task.** While a task waits for review, the project's Leads and the admins can change who reviews it, on the task's page or from the project's backlog, which now also lists the tasks waiting for review. They choose one of the people who can review that task at that moment, or leave it to anyone who can. The person chosen is told. If the reviewer named can no longer review the task, because they lost their standing, their access or their place in the project, the page says so and asks for someone else. The action is not offered on work that the federation's stewards review.
- **Applying an approved name form.** Once the ruling on a name-form query is approved, an admin of the area can apply it to the records from the query's page, without a change file. The page gives how many records will be changed and lists every field, 50 at a time, with its text before and after, and those left out with the reason: the record no longer exists, the field has none of the variants, a variant overlaps the approved form in it, the new text is too long, someone has an unsaved draft of the record, or the whole federation shares it and the admin is not one of its stewards. When queries were ruled together, all of them are covered. A ruling whose approved form or one of whose variants is longer than 500 characters cannot be applied from the page. If someone edits a record after the admin reviews the changes, Fisqua leaves out all its fields and lists them. Each change is recorded in the record's history with the query it cites and the person who applied it.
- **Reverting an applied name form.** Each application is listed with the imports under Runs, for whoever works in the area of the query, and an admin of that area can revert it from the run's page. The fields get their earlier text back, except those edited since, which are kept and listed. Fields that already had it are counted. A run that stopped partway can be reverted too, and if a revert stops partway, the run can be reverted again. If the run changed records the whole federation shares, only the federation's stewards can revert it. A run that was never started can be discarded from its page after five minutes, so that the ruling can be applied again.
- **`fisqua capture old-tiles`.** Each time a published volume is processed again, its earlier images stay in storage. With this command, an operator lists the image sets that were replaced, with their size and, for each one that cannot be deleted, the reason. A set can be deleted if it was replaced more than 90 days ago and nothing refers to it. The operator deletes the sets of a list by confirming it, and Fisqua keeps a record of who deleted each one and when.
- **Correcting the codes of published records.** In a descriptions change file, an operator can use `recode-description` to give a record another reference code, or to exchange the codes of several. The former code, the preserved images and the published manifest stay with the record. Fisqua refuses a code another record uses. If the record that had the code before still has its manifest at the address made from it, `set-images` gives the other record an address with a suffix, such as `--2`.
- **Replacing a published manifest.** With `update-manifest`, an operator can replace the images of a manifest that has already been published, or rebuild its text with the same images. Fisqua refuses an address another record uses, and copies every manifest the file reads before it writes anything, so that a run that stopped halfway can be finished with the same file.

### Changed

- **Standings replace the project roles of cataloguer and reviewer.** Lead is now the only role in a project. When you upgrade, anyone who was a reviewer in any project becomes a Reviewer, and every other project member or cataloguer becomes a Cataloguer. A member of a project with no standing can read it but not work in it.
- **Volumes and entries are assigned with tasks.** Existing assignments become tasks when you upgrade. A project's Backlog, My work and To review replace the Assignments tab and the separate dashboards of Leads, Reviewers and Cataloguers.
- **Promote is now Create descriptions.** A Cataloguer or a Reviewer prepares the descriptions of up to 200 approved entries of a volume, with their reference codes. Someone who administers records approves them. Fisqua creates all of them or none, and then writes their image manifests. The page lists any manifest that could not be written, with the reason, so that you can try again.
- **Capture QC is a task.** Fisqua files a review for each delivery of a volume. Your decisions are kept as drafts until every opening has one and you choose "Send to the scanner"; until then, the station receives none of them. The reviewers already assigned keep their volumes, now as tasks.
- **One list of problems for images.** Capture QC and the page flags of the segmentation viewer now offer the same problems: those of image quality, such as blur or glare, and damaged, repeated, out-of-order, missing or blank pages.
- **New people and places need a source.** Every new record made by hand needs a name, a type and a description that cites it. A person also needs a surname, given names and the office or function stated in the description. A place also needs its coordinates or a written location.
- **The email digest covers tasks.** It lists the tasks assigned to you, sent back to you, waiting for your review or approved, and who acted. Fisqua now marks a digest as sent before it sends it, so that nobody receives the same one twice.
- **Primary functions are counted across the federation.** The number beside a function in the vocabulary now covers the people of every workspace in the federation. If someone else has changed a term since you opened it, Fisqua refuses your change and asks you to look at it again.
- **Change files cite a task.** In the change files for descriptions and authorities, the `task` column replaces `decision`. Fisqua checks that each row does what the ruling of the task it cites says, and refuses a file that still has the old column.
- **More fields in the export for Zasqua.** Descriptions now include the publication note and the certainty of the date, and places include the radius of uncertainty and the written location. The first time you publish after upgrading, every file is written again.
- **Volumes with no page on zasqua.org.** When you add a volume to a project, Fisqua now also reads its reference code from the Reference field of its manifest.
- **Possible duplicates are answered in tasks.** You no longer merge a pair, or keep both records, from the list of possible duplicates. To answer a pair you take it, or an admin makes a task of it and gives it to someone. The merge and split pages of a record are as before. On the task's page, the comparison of the two records now also shows their outside identifiers, the people and places named in the same descriptions, and where each record came from. The list has its own entry, Duplicates, under Authorities, with the number of pairs that remain. Where tasks are turned off, Fisqua says on the page that nobody can answer the pairs for now.
- **Proposed terms have their own entry.** The vocabulary terms that await review are listed under Authorities, or under Records management for those who do not work with authorities.
- **Deleting a record with an open comment thread.** Fisqua refuses to delete a description, entity, place or repository while a comment thread on it is open, by hand or from the command line. Once its threads are resolved, they are deleted with the record. When an import is reverted, the descriptions with an open thread are kept, and the run page counts them. The same applies to a description with an open query.
- **A project's Overview.** The columns of cards on a project's Overview are replaced by the table of the Volume board, for the volumes of that project. To give the description of an entry to someone, use the project's Backlog.
- **Saving entries after the pages change.** If a volume is published again with new pages while you have it open, Fisqua no longer saves the entries you drew on the earlier pages. It tells you so and offers to reload the volume.
- **Capture previews are kept.** Processing a volume used to delete the previews of its original captures. Fisqua now keeps them, so that you can compare the pages with the originals while you check them and after the volume is published. The previews of images that were captured again are deleted once the new ones are published.
- **Publishing after a change of settings.** Fisqua refuses to publish a volume captured with a Captua scanning station if its collection's settings have changed since it was processed. The volume has to be processed again. While a volume is being published, the settings it takes cannot be changed, and a description cannot be moved if that would change them.
- **Tiles of a volume processed again.** Each time a volume is processed again, its image tiles are saved in a new folder, so that nobody is shown an earlier image kept by their browser.
- **`carry-gate-passes`.** The operator command now copies sample passes from media pipeline runner v1.7.0 to v1.8.0.
- **The page of runs.** Import runs is now called Runs, because it also lists the applied name forms. It opens for people who work with records or authorities once there is a run of their area; they are not shown the imports.
- **Name forms in change files.** When one of the variants is part of the approved form, the form is left as it is wherever a field already has it. Names are matched however their accents are encoded, and name variants are read one by one. If a variant takes only part of the approved form in a field, or applying the ruling again would change the field again, the row is refused, and the field has to be corrected by hand.

- **How pages are processed.** A processed page is now shown whole, on black. Until now, the color at its edge was extended into the margin, its sides were trimmed and its contrast was raised page by page. Now nothing is trimmed or filled in, and all the pages from one camera are brightened by the same amount. When the edge of a page or its fold cannot be told with confidence, the photograph is kept uncut and flagged for the person who checks the pages. This needs media pipeline runner v1.9.1, and each collection's sample has to be processed and passed again.
- **Deleting a preserved description.** Fisqua refuses to delete a description whose original images are preserved, by hand or from the command line. When an import is reverted, such a description is kept.
- **Preserving a volume whose code has changed.** New captures are added to the preserved object linked to the volume's description, even if that object is registered under an earlier code. Before, Fisqua looked for the object by the present code, which could belong to another record.

### Removed

- **Pending decisions.** The queue, its card on Home and its emails are gone. When you upgrade, every question in it becomes a task with its date and its comments: a proposed heading becomes a "Heading from a subject index" task, and a pair of records becomes a possible-duplicate task. Those already answered become finished tasks, and a pair that was kept apart is still left out of Duplicates. Links to the old pages, in emails or bookmarks, lead to the task, or to the Work board when there is none.

### Fixed

- **DACS and RAD forms.** Some fields were shown twice in these forms. Each is now shown once, and the DACS form has the certainty of the date, which it lacked.
- **Empty lists of genres.** An empty list was shown as `[]`. The field is now shown empty.
- **Every page of an entry.** A description created from an entry with no end of its own had only the entry's first page in its manifest. It now has every page up to the next entry, and the description screen and Create descriptions list the same pages. If the next entry's start moves after a description creation task is submitted, Fisqua refuses the approval, as it does for an edited entry.
- **An entry's start and end.** You could move the start of an entry past its own end. The viewer no longer lets you, and Fisqua does not save an entry changed that way.
- **Saving a long outline.** Fisqua saved the entries of a volume in several steps, so a save that failed partway could leave some entries saved and others not. The whole outline is now saved, or none of it.
- **Dialogs and the keyboard.** When you opened the dialog to share or delete a handlist, or to create a task, the keyboard focus stayed on the page behind and Escape did nothing until you clicked inside. In these dialogs, and in those to create and rename a handlist, the focus is now moved into the dialog, kept there while it is open and given back afterwards, and Escape cancels.
- **Actions on Retakes.** On a narrow window, the buttons of each request were past the edge of the table. They now stay in view.
- **Manifest addresses with a fragment.** A volume added to a project with a manifest address that ended in a fragment, such as `#page=1`, was taken for a volume with another manifest. Fisqua now ignores the fragment.
- **Replies to a comment pinned on a page.** When an entry was deleted, or its limits were moved, replies to the comments pinned on its pages were deleted or left out of the outline. They now stay under the comment they answer.
- **Entries nobody has been assigned.** When you opened the description page of an entry that nobody had been assigned to describe, Fisqua showed an error page. It now shows the entry, and says that it has not been assigned yet.
- **Autosave when you change entry.** If you edited the description of an entry and moved to another entry before Fisqua had saved it, what you had typed could be saved on the entry you moved to. What you type is now saved only on the entry where you typed it.
- **Comments that were not changed.** When Fisqua could not save an edit to a comment in the viewer, delete or resolve a comment, or move its pin, the page said nothing. It now says so, and why when your access changed.
- **Refused invitations.** When an invitation on the Users page was refused, for example because the address already belongs to an account in another workspace, the page said only that the changes were not saved. It now gives the reason.
- **Other people's drafts.** When two people edited the same description, entity, place or repository, the draft autosaved for the second replaced the first person's, and a save deleted whichever draft there was. Each person now has a draft of their own, and a save deletes only the draft of whoever saves.
- **Empty fields in the export.** Some empty text fields of descriptions and entities were exported as null, which Zasqua's strict validation rejects. Fisqua now exports them as empty text.
- **Access taken away while you work.** If your access to a workspace was taken away while you had a page open, a change to a task or a comment that you sent at that moment could still be saved. Fisqua now checks your access again as it saves. If it is gone, nothing is saved, and Fisqua tells you so. The same applies if the person you give a task to, or choose as its reviewer, has lost theirs.
- **Zoom on a federation's images.** The storage `provision-federation-storage` set up for a federation refused the addresses image viewers ask for, so its published pages could not be zoomed. The command now serves the images through a small Cloudflare Worker, and at the end checks that such an address is answered. For a federation already set up, run the command again; the operator's Cloudflare token also needs permission to edit Workers Scripts and Workers Routes.

## [0.11.1] - 2026-12-08

### Changed

- **Media pipeline runner v1.7.0.** Fisqua sends its jobs to runner v1.7.0. The runner no longer puts storage error text or spec values that could hold credentials in its callbacks and logs, stops a run once its callback can no longer be delivered, and refuses a spec whose prefixes or keys are not relative object paths.

### Fixed

- **The lead role in Spanish.** The Spanish interface named a project's lead three ways, "Líder", "Responsable" and "Coordinador", depending on the page. It now says "Coordinador" throughout, and the dashboard's role line reads "Coordinación de N proyectos".
- **Second copies after a Dropbox destination change.** Each Dropbox copy is now recorded with its root namespace. Copy retries, the check for an earlier version and `fisqua preservation retry-copy` work at the federation's current root and namespace, so a version copied only to an earlier destination is copied again to the current one, and a report for another destination is held for review. Fisqua no longer keeps a retry declined because of a setting once the setting is corrected, and reaches every federation's retries even when another federation's are declined. `set-federation-preservation` refuses a change to the second copy while a preservation run is open.
- **Append-only records.** An insert that reuses the id of an existing row of the audit log, the authority operations ledger, the change log or the task tables is refused.
- **The publish command's production reads.** The publish command now reads production under the same lock and pacing as the other commands, and you can cancel a read waiting for the lock with Ctrl-C.

Migrations 0145 and 0146 are forward-only.

## [0.11.0] - 2026-12-07

### Added

- **Preservation.** Fisqua keeps a registry of the preserved masters of a federation's digitized volumes and records checks that they have not changed. Each catalogue unit is preserved as an object in OCFL 1.1 (Oxford Common File Layout), a standard layout in which every object is a plain folder with its files, an inventory of them and a checksum for each, so anyone can read and check the files without Fisqua. Each capture round of a unit is a version of its object, and an object can have copies in more than one place, such as a B2 bucket and a Dropbox folder.
- **Registering existing objects.** `fisqua preservation register` reads the inventories of the objects already in a B2 bucket or a Dropbox folder and records the objects, their versions and the copy in that place. It links each object to the description with its reference code.
- **Fixity checks.** `fisqua preservation check` downloads every file of every version of a copy, compares each checksum with the object's inventory and records the result. With `--not-checked-since`, it skips copies whose latest check after that time was complete, whether it passed or failed, so you can resume a run that stopped.
- **Preservation of new captures.** When capture QC lifts its hold on a volume, Fisqua asks the media pipeline runner to write the volume's captures as the next version of its object, copy that version to the federation's second location and check the copy. Fisqua then registers what the runner reports. If the second copy fails, the object is marked below the copy policy: `fisqua preservation retry-copy` asks for that copy again, and `fisqua preservation intake-cleared` marks a run held for review as dealt with.
- **Preservation pages.** A federation's preservation steward has a Preservation item, last in the Digitization section of the sidebar. The Preservation page lists the federation's objects and the copy policy; for each object, it gives its copies, when each copy was last checked, and which checks are overdue or failing. Each object has its own page with its versions, its copies with their latest checks, and its history. The steward's dashboard counts the copies that need a fixity check.
- **Copy policy.** With `set-federation-preservation`, an operator sets a federation's copy policy: how many copies, in how many kinds of location, and how often each kind is checked. The same command records the root namespace of a Dropbox team folder that holds the second copy.
- **Registry backup.** Each day at 05:00 UTC, Fisqua writes the preservation registry as JSON to a backup bucket.
- **How certain a link is.** A description's link to a place or a person can record how certain it is: stated by the source (the default), probable (the source marks it with a question mark, as in "[Monterey?]"), or possible. You set the certainty in the link forms. On the record page and in the list of linked descriptions, "Probable" or "Possible" appears before the role. When a merge collapses two links into one, the less certain value is kept. In the authorities change file, `add-place-link`, `update-link` and the new `update-place-link` set the certainty. The certainty is exported as `attribution_certainty` in the Zasqua link files, and as `linkAttributionCertainty` and `linkRelationCertainty` in the CSV, Dublin Core CSV and JSON exports.

### Changed

- **"Volumen" in Spanish.** The Spanish interface says "volumen" for a volume throughout, and the volume and item counts on the lead's dashboard have singular and plural forms.
- **Media pipeline runner v1.6.0.** Fisqua sends its jobs to runner v1.6.0, which can write preservation versions and reach a Dropbox team folder.

## [0.10.0] - 2026-11-29

### Added

- **Description notes.** You can record processing information, a publication note and related materials on a description, each shown under its standard's own label in ISAD(G), DACS and RAD. All three are in the CSV template, the CSV export and the EAD3 export, and they are taken from AtoM imports. Related materials and processing information also go to Zasqua.
- **Volumes belong to their descriptions.** A volume in collaborative cataloguing is now tied to the description of the volume itself, as ISAD(G) has it. When you add a manifest whose description is already a volume in another project, Fisqua adds that volume to your project instead of making a second copy. Its pages are stored once, and its segmentation and entries are the same in every project that holds it. A person's role on a shared volume is the strongest role they hold in any project that holds it.
- **Volunteers switch.** An operator can turn on volunteers for a workspace that has collaborative cataloguing. This is groundwork for assigning work to volunteers in a later release.

### Changed

- **Every change is recorded with its author.** Fisqua now records, in the same write as the change, who made each change to a description, person, place or repository, and what it was before. This covers hand edits and saves, links added, edited, reordered and removed, records created and deleted, moves in the tree, merges, splits, and the command-line runs that change records. The records for people, places, and repositories now include who created them and who last changed them.
- **Adding a manifest needs its description.** A manifest whose reference code matches no description in the workspace is refused, with a note to create the description first.
- **A description that is a volume can't be deleted.** Deleting a description that is a volume in collaborative cataloguing is refused until the volume is removed from its projects: from the description's page, from an import revert, and from the command line. Before an import revert starts, Fisqua lists the descriptions in the way.
- **The institution records fill needs an operator.** You now run it with `--actor-email`, so that each change is recorded under a person. An email that matches no one is refused before anything is written.

### Fixed

- **Collaborative cataloguing off means off.** In a workspace with collaborative cataloguing turned off, a workspace admin could still read its projects and their members through the cataloguing pages' data. Fisqua now checks the switch on every cataloguing page, invitation and project membership.
- **No loops in the tree.** Two people moving descriptions at the same time could place a description under one of its own descendants. Fisqua now checks for that as it makes the move.
- **Fisqua checks places for changes before a merge.** If a place was saved after you opened the merge, Fisqua tells you, and merges only when you confirm, as it already does for people.
- **EAD3 exports under ISAD(G) validate.** Administrative and biographical history was written where EAD3 doesn't allow it, so an ISAD(G) export with that field filled failed validation. It is now written as `<bioghist>` under every standard, and at component level too, where it used to be left out.

## [0.9.0] - 2026-11-27

### Added

- **Command line for bulk changes.** Operators change people, places and descriptions from a reviewed spreadsheet, with `scripts/fisqua.ts`. Each file is first planned, which shows exactly what would change and writes nothing. It is then applied as one unit that either succeeds whole or changes nothing, and is read back. A file can create, update, merge, split and delete people and places; add, change and remove their links to documents; record relations; rename a function; and set a description's fields, images, former codes and digital flag. The report gives the code of every record a file creates. Operators can also export, publish to the public site and record capture decisions from it. Production needs explicit confirmation. Production reads run one at a time, at least 1 s apart, with at most 1,000 rows each and a 5-minute limit per read.
- **Digitization queue.** From the Descriptions screen or any search result, you add the descriptions you want digitized to the digitization queue. A Captua scanning station paired with the workspace receives the queue, works through it, and reports any item it can't take, with the reason.
- **Pairing a scanning station.** A workspace admin pairs a station by typing a short code shown on it. This replaces copying a link token by hand.
- **Finding documents from the station.** The operator can look up a description by reference code, or search for it, and start capturing a document that isn't in the queue.
- **Openings and pages never captured.** A missing opening or page is marked at the station and reported to Fisqua. Fisqua holds the volume back from processing until that opening or page is captured, or closed with a reason.
- **Calibration shots.** A station can send, with a volume, the color-card photographs each camera takes at the start and whenever the operator changes the exposure or zoom. Fisqua keeps them with the volume, checks each one on arrival, and never counts them as pages (exchange contract 1.12).
- **Capture QC.** Each captured page pair can be approved, rejected for retake, or excluded, which keeps it out of the document without a retake. Fisqua records who decided what each time decisions are saved. The list of volumes to check shows whether each is ready, still being prepared or failed, and lists the ready ones first.
- **Relations between people.** When a document says one person was another's widow, guarantor or attorney, you can record that relation on the link, with its certainty and details. A person can have a recorded gender, so that a relation reads correctly. Each federation defines its own kinds of relation. Relations are kept in Fisqua and are not yet shown on the public site.
- **Records of repositories and their supporters.** Each repository's page holds its ISDIAH description and the institutions that supported its cataloguing, with their credit. The federation records who keeps the catalogue online. Fisqua writes one attribution line from these into every published EAD3 and Dublin Core record and IIIF manifest.
- **Licence and citation.** Each repository's record holds its catalogue's licence. The federation holds Spanish and English citation templates, for the public site and for a single record.
- **Interface language.** Each workspace sets a default language, Fisqua remembers the language you choose, and emails go out in the recipient's language.
- **Platform admin.** A role for the people who run a Fisqua installation, with access to every live workspace.
- **Following a publish.** The publish page lists every step from the start and ticks each one off. A fonds that hasn't changed since the last publish is skipped.
- **Merged records keep their address.** The code of a record merged away leads to the one that remains.
- **Each page has its own browser tab title.**

### Changed

- **The automatic check for duplicates** shows a pair only when something besides the name supports it: an office both hold, a person both appear with, or a document that names both. Each pair lists those facts, with both records' dates and shared places. Pairs whose dates are more than five years apart, pairs a document relates to each other, and near spellings of two one-word names are left out. A scheduled job keeps the list current within minutes of any change, wherever it was made. The pair page shows, for each record, the descriptions that name it, the people and places those descriptions also name, and where the record came from.
- **Merging two people needs evidence:** a fact besides the shared name (dates, an office, kin, a place or a matter) and a description on each side that shows it. Fisqua stores that evidence with the merge.
- **The export to the public site** carries when each record was last changed and each person's functions. It counts only published children, and gives every published description the address of the METS file the public site writes for it. A record you unpublish is removed from the public site at its next update, and the next publish takes merges and splits to it.
- **Publishing refreshes a description's own image manifest** when its title, scope or homepage label changed since the last publish. It leaves the rest of the manifest as it was.
- **The descriptions index.** A publish of some fonds keeps every other published fonds in the index the public site builds from. It refuses to run when the stored index is incomplete.
- **Document and place roles** come from each federation's own list, not a list fixed in Fisqua.
- **One row per function.** A person's record holds each function once. Editing, merging, splitting or a bulk change no longer adds one it already has.
- **The publish page** shows at once and loads its counts afterwards. It is now under Import and export.
- **Publishing needs the right to publish.** A failed run no longer blocks the next one.
- **Image processing** runs at most four review runs at a time.
- **Federation staff can work in every area** of the federation's workspaces.
- **The version number is shown in the sidebar.**
- **Spanish wording:** the ISAD(G) names of description levels; «espacio de trabajo» and «fusionar»; «el equipo» for the scanning station; «par» for a pair of possible duplicates; curly quotes; and a plural form for exact millions.
- **The Fisqua mark** uses the pomegranate ink drawings.

### Removed

- **Fisqua's own METS files.** The public site writes them; Fisqua still gives each published document its METS address.
- **The one-off operator scripts for bulk changes,** which the command line replaces.

### Fixed

- Edit forms for people, places and descriptions could erase fields they don't show, such as a record's ids in earlier systems.
- Saving a form, a split, a delete or a vocabulary change could overwrite a change someone else had made since you opened it; these are now refused.
- Merging two people lost the functions of the one merged away.
- The merge screen's search for the record to keep found nothing.
- After a person was split into two records, each came back as a possible duplicate of the other.
- The EAD3 export didn't always treat the top of a fonds as the top of the finding aid.
- Retyping a function term kept the term chosen before.
- Sign-in and workspace pages failed with an error while the database was briefly overloaded. Fisqua now retries the reads, and shows a page asking you to retry if it still can't answer.
- Volumes partly checked, with retakes requested, dropped off the capture QC list.
- A page file name or key with a control character passed delivery and aborted its volume in processing. It is now refused at delivery, and refusal messages escape such characters.
- Links to World Historical Gazetteer and Getty TGN records led to a portal page and to linked data instead of the readable record.

### Compatibility

- A scanning station on Captua 0.3.0 needs Fisqua 0.9.0. Fisqua 0.8.0 refuses its deliveries that record a page never captured.
- Migrations 0111 to 0129 are forward-only. Downgrading to 0.8.0 is unsupported.

## [0.8.0] - 2026-10-30

### Added

- **Captua link.** A workspace's Captua scanner unit delivers its capture manifest to Fisqua over HTTPS and asks how its volumes are getting on. Fisqua checks every image the manifest names against the federation's masters bucket, registers the volume and its pages in one guarded write, and answers with the state the exchange contract defines for each volume. Each unit has its own token, which Fisqua keeps only as a hash and limits to its workspace's delivery and status calls, at 60 calls a minute. Until processing starts on a volume, Fisqua replaces its manifest with a newer one; after that, it refuses a newer manifest. Volumes registered from a manifest file with the `register-capture-volumes` command get the same delivery record, so capture QC and the hold on processing apply to them too. A manifest at contract version 1.5 may give an image's orientation as `rotateDeg`, a clockwise quarter turn counted from its stored pixels. Fisqua and the runner (v1.2.0 or later) use it instead of the EXIF tag, and capture QC rotations are counted after it. Masters and their tags are never changed.

- **Digitization.** A new per-workspace capability, switched on by an operator, adds a Digitization section to the sidebar with four screens. Volumes lists every volume the scanner has delivered, with its state and next step. Capture QC lists the volumes waiting for review, with their reviewer, the approved, rejected and undecided openings, and the days waited, and lets an administrator assign or reassign the reviewer. Retakes lists the openings rejected for retake and where each stands: requested, sent to scanner, or replaced. Scanner shows the unit, when it last called Fisqua, and its token, which administrators make, replace and revoke there; Fisqua shows a new token once and stores only its hash. Volumes and Scanner are for workspace administrators, digitization administrators and federation stewards; Capture QC and Retakes are also open to a volume's assigned reviewer.

- **Capture QC.** The unit of decision is the opening. A reviewer approves it, or rejects it for retake with a reason (motion blur, glare or reflection, shadows, out of focus, exposure, debris on surface, framing, obstruction, other) and a note, which Other requires. Rejecting a two-image opening asks which side to retake: left, right or both. A rotation correction is recorded per image in quarter turns, and the media pipeline applies it before processing. The unit receives the decisions at its next call. Fisqua holds a volume back from processing until every opening is approved, and a decision can be changed until processing starts. An opening the manifest marks `rejected` counts as not approved until a newer delivery replaces it, and the unit is told `retakes_requested` once every other opening is approved. When a retake arrives, Fisqua carries over the approval of every opening whose images did not change, so the reviewer looks again only at the new images.

- **Capture QC viewer.** Openings appear as a scrolling column of pairs or single images, with the decision controls, rotation and opening number in the margins. Zoom runs from 25% to 200%, the contact sheet shows review thumbnails, and filters narrow the column to undecided or rejected openings. Keyboard shortcuts cover approve, reject, rotate, moving between openings and undo. For an opening delivered again after a rejection, the viewer offers the earlier images in place, with the reason they were rejected. A decision can be cleared until the unit has fetched it.

- **Review images.** When Fisqua registers a delivery, it starts a review run that tiles the unprocessed previews, exactly as captured, into a private review-tiles bucket of the federation. The viewer reads the tiles straight from that bucket with a download authorization limited to the delivery's folder and to a short time. Volumes shows Preparing review images while the run is open, and Retry if it fails. Reviewers can approve and reject without images in the meantime. The processing run deletes a volume's review tiles once its own tiles are verified.

- **Media pipeline.** Fisqua sends image processing to a separate runner on GitHub Actions, dispatched through a GitHub App, and receives the runner's reports by callback. The media pipeline needs this runner, which is not yet public; the rest of Fisqua works without it. Fisqua records each run, its jobs, the volumes in it, the pages the runner flags for review, and the gate pass a recipe needs, after a sample run, before it runs at scale. A recipe declaration on a description sets the platen, background, output class (tonal or bilevel), OCR language and preset. A volume flagged as restricted is never put in a run or published. For volumes registered from a Captua manifest, the runner checks each page's SHA-256 when it pulls the file and stops the volume on a mismatch. The capability is set per workspace by an operator. Federation stewards start runs on member workspaces' volumes; a member workspace's own administrators do not. There are no run screens yet: a processing run is started by a request to the start route, and recipe declarations have no form.

- **Publishing processed volumes.** Fisqua builds each IIIF manifest's descriptive fields from the description, its repository and the workspace: rights statement, attribution in English and Spanish, public site, provider and METS link. The operator forms for repositories and workspaces edit these settings, and a run is refused for a repository with no rights statement or with an attribution in one language only. Publishing copies the manifest to its public address without overwriting, and replaces a description's migrated page-1 transcript with the pipeline's pages, keeping the old text. It is off unless the deployment sets `PIPELINE_PUBLISH_ENABLED`.

- **Pipeline storage per federation.** Pipeline output goes to buckets recorded on the workspace's federation, under each workspace's slug. Operator commands create or adopt the federation's tiles, masters, manifest and review-tiles buckets and Fisqua's keys (`provision-federation-storage`), each workspace's runner keys (`provision-tenant-storage`), the shared working bucket (`provision-working-bucket`), a capture unit's upload and read keys (`provision-appliance-key`) and its link token (`scanner-token`). Every command does a dry run unless told to apply, and production needs `--confirm-production`. Each bucket records its role in its bucket info, and the commands refuse to issue keys over a bucket recorded for another role, environment or federation.

- **Captures made before contract naming.** `copy-renamed-captures` copies images captured before Captua named files by the contract into the masters bucket under contract names, from a rename map Captua supplies. It copies on the server, checks each copy's SHA-1 and size, never overwrites, and stops on any earlier version, hidden file or unfinished upload at a destination key.

- **Area administrators.** Four roles each administer one area of a workspace: Records admin (descriptions, repositories and vocabularies), Authorities admin (entities, places, authority decisions and authority handlists), Imports admin (imports) and Digitization admin (the scanner and its volumes). Workspace admins and super admins administer every area. The sidebar, the dashboard's counts and its search box follow the areas a person administers. Machine-readable exports are open to the administrator of the records' area and to the imports administrator. An area role applies only in its own workspace and does not carry through a federation grant.

- **Granting roles.** Roles are granted and revoked on a person's detail page. Workspace admins and super admins grant their workspace's members the workspace roles: Workspace admin, Reader, the four area admin roles where the workspace has the area, and Cataloguing admin and Cataloguer where it uses crowdsourcing. Only super admins grant Super admin and User manager. A super admin at home on the federation's lead workspace grants and revokes federation stewards, and stewards grant and revoke federation staff; a steward with no workspace role can open the users list and the detail page's Federation section for that purpose alone. When workspace admins and super admins invite someone, they can choose an initial role: Workspace admin, Records admin, the admin role of each other area the workspace has, or Reader. No one can change their own roles, the last workspace admin cannot be removed, and during an operator's impersonation session no role or federation membership can be changed and an invitation carries no role. A change is saved only while the person's roles are still as the page showed them. Fisqua records each role change, federation role change, project membership change made on the detail page, and invitation in the audit log, and the detail page shows them, with who made each one, in the person's access history.

- **Users by area.** The users list shows each person's access as one badge per area (Platform, Federation, Records management, Authorities, Cataloguing, Digitization, Imports and exports), marked as administering or working in it, with search by name or email and an area filter. People from other workspaces in the federation who work here appear in a separate, read-only table. The detail page shows the profile, then a section for each area the viewer may see, with project memberships under Cataloguing, reviewed volumes under Digitization, and the person's access history from the audit log.

- **Reader.** The archive-user role becomes Reader, a read-only role for published records. A Reader opens Records, the workspace's published records, and each record with its published parent levels, its published children, and the people and places linked to it. Records pages show published records only, to everyone who opens them; records administrators can open them too.

- **Sidebar sections can be folded**, each with its own show and hide control.

### Changed

- **Dates and times appear in your own time zone.** Fisqua writes dates in the zone your browser reports, and in America/Los_Angeles until the browser has reported one. Relative times ("5 minutes ago") are measured from the moment of the request. Dates in machine formats stay in UTC: API answers, export data, Captua messages and OAI datestamps.

- **Transcripts are stored page by page.** OCR text moves out of the description into its own table, one row per page, with a full-text index. The description page shows a Transcript line with the number of pages, linked to a transcript view that pages through the text and finds words in it. The transcript is no longer a field on the description form.

- **Imports write OCR text to the transcript.** An import that carries OCR text writes it as page 1 of the description's transcript. An update that would replace pages the media pipeline produced is refused before anything is written, and a blank cell keeps what is there.

- **Merges and splits move only your workspace's links.** On a person or place shared by the federation, a merge or split moves the links on your workspace's descriptions; other workspaces' links stay on the record merged away or split.

- **Workspace admins reach the users area.** The sidebar's Users link, the dashboard's Admin button and its link to manage users now appear for everyone the users page admits, and no longer depend on crowdsourcing. With crowdsourcing on, workspace admins also see All projects and Team.

- **The Collaborative cataloguing item Manage users is now called Team**, the name of the page it opens. The dashboard's Manage users button, which opens the users area, keeps its name.

- **Members with no role, project membership or grant are kept to the no-access page** and their own settings, for data requests as well as pages.

- **One publish per workspace at a time.** Fisqua refuses a second publish while one is running, and the publish page says why a start failed.

- **Publishing to Zasqua writes the files the public site needs.** The export now includes `entity_links.json` and `place_links.json`, written in parts across workflow steps so that a large catalog fits; a `mets_url` built from the workspace's METS address, and none when the workspace has no such address; an `id` on every place; entity functions as an array, or no field when there are none; and `former_codes` and `former_reference_codes`, so a site can redirect retired addresses.

- **Digest emails default to daily.** New accounts start on a daily digest, and the upgrade moves accounts on the hourly digest to daily.

### Removed

- **The cataloging users page.** `/admin/cataloguing/users` redirects to the users list filtered to Cataloguing.

- **The OCR text column on descriptions** (`descriptions.ocr_text`), replaced by the page-by-page transcript. The upgrade copies each description's text into page 1 before dropping the column.

### Fixed

- **Description links could reach into other workspaces.** A direct request could change, remove or create a link between a description in another workspace and a person or place; merges, splits and pair merges could move or drop other workspaces' links on a shared record; and the pages of a shared person or place listed, counted and opened descriptions held by other workspaces, transcripts included. Every link action, merge, split and authority page now works only on the request workspace's descriptions.

- **A request to the Team page could remove a membership in another workspace's project** when it named the membership's id.

- **Writes from other sites were not refused reliably.** A request missing its `Origin` header passed, a forwarded host header was trusted, and resource routes had no check. Fisqua now refuses any write that carries the session cookie unless it comes from the page's own origin, and refuses sign-in requests posted from another site, which could otherwise send a sign-in email to any address.

- **A direct data request for a vocabulary page skipped the check that the workspace uses vocabularies**, and vocabulary usage and authority link counts included other workspaces' descriptions.

- **The sidebar cut off My settings and the users link** on workspaces with many capabilities switched on. The sidebar can now be scrolled.

- **A date near midnight could show as two different days**, one in the server's rendering and one in the browser's, and relative times could disagree the same way.

- **The tenant clear command read no rows from a remote database**, so its before-and-after counts came back empty.

## [0.7.0] - 2026-08-17

### Added

- **Switch workspaces from the top bar.** The bar names the workspace you are actually in, the dashboard is scoped to it, and signing in is tied to your account rather than to one institution.

- **Search across the whole workspace.** One box reaches descriptions, entities and places together, with filters, sorting, and browsing for when you have no search term yet. An advanced view adds a query grammar, per-field criteria and date ranges. Open to every workspace member; records for people and places still require an administrator.

- **Handlists.** Working lists you assemble by hand. Each list holds one kind of thing — records, entities or places — keeps the order you put them in, and stays put. Share one read-only or for editing, search within it, and add to it from a search result or from a record's own page. The add dialog tells you which of your lists a record is already in.

- **Self-service export.** Choose what to export, in what shape and in what format. Four ways to define the set — everything, a search, a handlist, or a hand-picked selection — and four formats: Fisqua canonical, Dublin Core, JSON and EAD XML, plus a print-ready finding aid. Every run is recorded: what left, in what shape, and when.

- **Pending decisions.** One queue for everything awaiting a judgement — authority proposals, suspected duplicate pairs and vocabulary review. Each one states what it is asking you to decide, names a suggested action, and shows the evidence behind it. Decisions carry comment threads their authors can edit or withdraw.

- **Bulk selection.** Tick rows in search results or in the descriptions, entities and places lists, then add the selection to a handlist or send it straight to export.

- **Field guidance from the descriptive standards.** Any field can show what its own standard says the element is for, with the element cited — ISAD(G) and DACS in the standards' own words, RAD summarised — in English and Spanish.

- **Notifications.** Digest emails collecting what has happened since the last one, with frequency and language set per account.

- **Each workspace owns its own people and places.** Sharing them into a federation is something you opt into, not the default.

- **Roles a workspace assigns itself.** Workspace administrators can now grant the roles their own institution needs.

- **Legacy identifiers appear on the record page**, so numbers carried over from a previous system stay visible.

- **Records management explains itself** in workspaces that do not use crowdsourcing, instead of showing an empty page.

- **In-app links to the guide.** Every step of the imports journey — and the run and revert surfaces — carries a help link that opens the matching page of the public guide in the reader's own language.

- **The guide opens inside Fisqua**, at `/docs` and `/guia`, in the reader's own language.

### Changed

- **Authority codes name the institution that made the record.** Entity and place codes used to be minted under one hardcoded prefix, so every institution's records carried Neogranadina's mark. Each maintaining agency now has its own prefix: Neogranadina keeps `ne-` and `nl-` for its shared authority space, and an institution that maintains its own people and places mints under its own — the Santa Barbara Mission Archive-Library's records take `sbmal-e-` and `sbmal-p-`. The prefix records who did the identifying and enriching that produced the record, and never changes afterwards, so a code stays a stable citation even if the record later changes hands.

- **The new-description form asks for what the level requires.** The fields on the form now follow the level you choose, drawn from your own descriptive standard.

- **Merging and minting authority records are now recorded like other edits.** When two records are merged, or one is created from an accepted proposal, the workspace keeps what the records said beforehand, so the change can be traced or undone.

- **The interface is fully bilingual.** Every piece of text in the interface now exists in both languages, and the Spanish has been reconciled to a single house style rather than varying from screen to screen.

- **Saving behaves the same way across every admin form.**

- **Duplicate detection reads more like a person would.** It now catches pairs that differ only by spelling or by the ending of a word, for both authority records and vocabulary terms.

- **Counts, dates and durations follow the reader's language.**

- **Error pages look like Fisqua and speak your language.** A 403, 404 or 500 now renders as a proper page in English or Spanish — the 404 explains that nothing in this workspace has that address, rather than implying the page might exist elsewhere.

### Fixed

- **Descriptions could only be created at section and volume level.** Every other level was refused for fields the form never offered. Reported by @reallybigmess.

- **People holding a federation grant were bounced at login** to a wrong-workspace page instead of being admitted.

- **Dashboard feedback listed items that had been deleted.**

- **Images promoted from crowdsourcing did not appear**, because their manifests were written to an address the site did not serve.

- **Broad searches could exceed a database limit** and return nothing.

- **Four viewer toolbar labels never resolved** and showed their key instead.

- **Names with apostrophes or accents displayed as strings of symbols.**

## [0.6.0] - 2026-07-17

### Added

- **Imports capability flag.** A new per-tenant `imports` capability (off by default) gates the imports module: tenants with the flag see an Imports entry in the admin sidebar and its landing page, and operators can enable or disable the capability per tenant. Without the flag, the surface is indistinguishable from a missing route.
- **Stewardship records (groundwork).** Bulk operations gain a commit-like envelope: a `stewardship_runs` table records who ran an import or revert, a required operator message and justification, lifecycle state, and revert linkage. The existing changelog becomes the journal of record — entries now carry the run they belong to and an operation kind (create, update, delete, link, unlink), protected by database-level append-only triggers. A static journal-coverage test fails the build if a new code path mutates journalled records without composing matching journal entries.
- **Import transform engine.** The pure-function core that turns mapped CSV columns into description fields: direct copy, default-when-blank, a constant value for fields that are structural properties of a format rather than columns in it, labelled concatenation, split-and-rejoin for pipe-delimited multi-values, controlled-vocabulary remapping with safe defaults and unknown-value logging, and carry-forward for blank-means-repeat-the-row-above columns. Lossy or surprising steps surface structured warnings — nothing degrades silently.
- **Archival date parser.** A single parser for free-text date expressions in English and Spanish (including forms like "3 de marzo de 1875" and `setiembre`), with ranges and a certainty vocabulary: `ca.`/`circa` mark a date approximate, `?` marks it uncertain. Ambiguity is flagged, never guessed — day-month ambiguity, reversed ranges, and out-of-range days each produce a named warning for review. US-style slash dates are read too, month-first on request, matching real migration data.
- **CSV upload and mapping profiles.** The imports landing page now accepts a CSV upload, validates it on the way in, and stages the file with a metadata record. Every rejection is by name, so nothing is silently corrupted: non-UTF-8 encodings (UTF-8 with or without a byte-order mark is accepted), files with an unclosed quote, files with duplicated column names, and files with no data rows are all turned away before anything is stored. Uploads can be discarded (the file and its record are kept for audit, never deleted). Mapping profiles map a spreadsheet's columns — matched by header name, never by position — to description fields for the workspace's descriptive standard, each column carrying an optional transform that survives edits intact. Profiles are per-workspace, named uniquely, and versioned — the version moves only when the mapping itself changes; a federation lead can share a profile so member workspaces can use it read-only. A migration whose dates arrive already parsed can bind its own certainty column directly, rather than re-deriving it from free text through the date parser.
- **Import staging store.** Uploads and their artefacts are held in a dedicated staging store with two backings selected by an explicit setting: Backblaze B2 in production and the workspace's existing object store for development and testing. Keys are scoped per workspace by construction.
- **Identifier discipline.** Imported rows resolve strictly by reference code, and identifier failures never guess: blank codes, in-file duplicates (every colliding row is rejected — file order is never taken as evidence of which duplicate is correct), unresolvable parents, and cycles each block their row into a named reject. Parents are ordered before children by real dependency resolution, supporting both a container tree built from one file and items filed into containers that already exist, and a row whose parent was rejected — for any reason, identifier or validation — is itself rejected, transitively. The validation pipeline runs the workspace's descriptive-standard validator on every assembled row; over-length values are rejected, never truncated. Source-system identifiers are archived into the record's legacy identifiers: several source columns may feed them, each entry tagged with a provider derived from its column, so source identity survives the migration. Throughout, the asymmetry holds — identifier failures reject, but an unrecognised describing value degrades to a safe default and is reported as a warning.
- **Dry-run report.** A dry-run classifies every row as a create, update, skip, or reject without writing anything, and produces two downloadable artefacts: a report with counts by named reason, and a rejects CSV carrying each rejected row's original columns verbatim plus its row number and reason. The report page shows the counts, a rejects table, and download links.
- **Readiness check and step-chain journey.** Before a dry run, a Check step surfaces what would go wrong grouped by problem class rather than as a flat row table — required-field gaps per description level (with the count of rows affected and the forward cascade of descendants that would reject with them), identifier problems named with their rows, and informational notes — and turns each required-field gap into an explicit decision: accept the class and import those rows honestly sparse (recorded on the run's stewardship record), or follow named instructions to fix the file, with the dry run gated until every decision is made and identifier problems never an accept option. The upload page becomes a four-step journey — Upload, Check, Dry run, Import — and reject reasons now name their specifics everywhere they render: the missing fields, the rejected parent, the colliding rows. The imports landing is the journey's first step: the same step rail with the upload form as its pane, staged uploads listed as resumable chains with a state line saying exactly where each stands, and finished uploads linking to their run. A discarded upload can be hard-deleted — its row and staged file, behind a confirmation — while imported uploads are never deletable, their file being the run's source of record.
- **Reversible import commit.** Committing an import is a separate, explicit act, gated twice: a dry-run report must exist and its mapping profile must still be at the version the report was generated against — a profile edited since the dry-run is refused until a fresh dry-run runs. Each upload commits exactly once: a duplicate submission mints nothing and is refused by name. The operator states a required run message (and an optional justification) and picks the repository new records are filed under. The commit runs as a durable workflow that re-derives every row from the staged file and the pinned profile — the report is advisory, never the write input — and applies the changes in bounded, retry-safe batches: records are created or updated, never deleted, matched by reference code and re-queried by natural key. Updates are conservative by construction: a blank cell keeps the record's current value, legacy identifiers merge without ever dropping an archived entry, and a record whose file values already match is left untouched and counted as unchanged. New records are stamped with their author and filed into the hierarchy (container trees from one file and items into existing containers both work); container child counts are reconciled after the writes, and imports never re-file an existing record — a differing parent in the file is named in the dry-run report, not applied. Every create and update is journalled in the same atomic step as the write it records, with full before-images, so the run is reversible. The final counts are derived from the writes actually performed — created, updated, unchanged, skipped, rejected.
- **Revert runs.** A completed import can be reverted — as a new, recorded run with its own required message, never as an erasure. The revert walks the import's journal in reverse: records the import created are deleted, records it updated are restored to their before-images, and every compensating write is journalled under the revert run, so a revert is itself reversible — reverting a revert re-applies the original. Nothing is forced: a record edited since the import is kept and reported, a created container that has since acquired new child units is kept, and a reference code that has since been reused blocks re-creation. The run's results state the reverted and kept counts honestly, by reason, with a downloadable report; an import can be reverted once, and the runs pages link target and revert both ways.
- **Import run surfaces.** A runs list and run detail page record every committed import: its message and justification, author, mapping profile and version, live progress while it runs, counts by kind when it finishes, an error message if it fails, and download links to the run's source, report, and rejects artefacts. Both are scoped to the workspace — one workspace never sees another's runs.
- **Starter mapping profiles.** The imports page now offers "my data comes from…" starters so an archive need not map a common export format by hand: AtoM's ISAD(G) CSV, Colombia's AGN FUID inventory, the Endangered Archives Programme (British Library) listing, and the Modern Endangered Archives Program (UCLA) item-level template. Each starter's column mappings are traced to a verified template header list, and each is offered only for the descriptive standards it fits. Picking one mints an ordinary, editable per-workspace profile from the definition — stamped with its starter and opened in the editor for review before first use — so later refinements to a starter never disturb profiles already minted. Each mint uses the starter's fixed name, so adopting the same starter a second time means renaming the existing profile first, then picking the starter again. A "start from scratch" option keeps the hand-mapping flow.
- **Fisqua template.** For an archive starting a catalogue from nothing, a downloadable template CSV is generated from the workspace's own descriptive standard — one column per field — with a matching pre-built "Fisqua template" profile, so filling the template and importing it needs no mapping at all. The template's headers are pinned by a build-failing snapshot: any change to the field set fails the build until the snapshot and the template version are updated together. The same projection is the shape the future export pipeline will emit, for symmetric round trips.
- **Repository form assists.** Creating or editing a repository now offers a country picker — a bundled ISO 3166-1 list in English and Spanish — that fills in the ISO country code, and suggests a repository code following the house convention (a country prefix plus the initials of the significant words of the name). The suggestion stays editable and is never overwritten once set by hand. Each field carries help text describing where its value is used, so the person filling the form knows what each entry affects.

## [0.5.0] - 2026-07-12

### Added

- **Federations.** Institutional tenants can now be grouped into a federation that shares one authority space. Entities, places, and controlled vocabularies are lifted from tenant scope to federation scope, so member institutions describe their holdings against a single shared set of people, places, and terms instead of maintaining parallel copies. Archival descriptions remain tenant-scoped.
- **Federation stewardship.** Structural changes to shared authorities are gated behind steward grants held at federation level: member institutions read and link shared records, while designated stewards curate them.
- **Federated publishing.** The publish pipeline now operates at federation level: export runs record their federation scope and read across member tenants' data.
- **Authorities module.** A complete workspace for curating the shared entity and place authorities, gated per tenant by a new `authorities` capability flag (tenants without it keep read-and-link behaviour unchanged).
- **Merge and split workbenches.** Full-page workbenches for merging duplicate authority records and splitting conflated ones. Both sides of a merge — and every group of a split — show context cards for the linked archival descriptions (metadata, names as recorded, scope snippets), so the person deciding sees what each record is actually attached to. Merges are soft: the losing record points at the winner and stays consultable.
- **Authority operations ledger.** Every merge, split, and deletion of an authority record lands an append-only ledger row, protected by database-level immutability triggers and written in the same atomic batch as the operation itself, carrying full pre-images of anything the operation removed. Deleted records stay reconstructible, and per-record history pages render the ledger.
- **Duplicates worklists.** Candidate-duplicate queues for entities and places, with merge entry points and "not a duplicate" dismissals that are recorded in the ledger so refuted pairs stop resurfacing.
- **Places map explorer and coordinate editing.** Place authorities gain an interactive map (MapLibre GL with MapTiler tiles), a coordinate editor with pin placement and geocoding search, and a controlled coordinate-precision vocabulary (exact, approximate, centroid, uncertain). A derived geocoding status distinguishes missing, needs-review, and located places, backed by a "coordinates to review" worklist.
- **Combined places surface.** The places list and map are now one surface: list and map panes side by side, accent-insensitive full-text search, place-type and external-identifier filters (TGN, HGIS de las Indias, WHG) with per-row badges, a show-merged toggle, and live re-filtering as the map viewport moves.
- **Authority record pages redesigned.** Entity and place records use a two-column layout that keeps the record fields and map in view while linked descriptions render as a worklist: search within links, role and repository filters with live counts, sorting, page sizes, and click-to-unfold context cards. Where a link's evidence lives in transcribed text rather than structured fields, the worklist surfaces OCR snippets with match highlighting, steppers for repeated matches, and an on-demand full-transcript view.
- **Notes on authority records.** Entities and places gain public and internal notes fields.
- **Entities list filters.** Type pills, an attested-year range filter, a function picker, a sortable linked-descriptions column, and a columns toggle for the external-identifier columns.
- **Role vocabulary, grouped and fully labelled.** The 33 entity roles and 7 place roles are organised into canonical groups; the entity and place linkers use grouped, localised pickers; every role carries complete English and Spanish labels, with a regression suite keeping enum and label sets in lockstep.
- **Reference federations.** Two working federations ship as the reference deployment: Neogranadina, with the Archivo Histórico de Rionegro partitioned into its own member tenant and Komuni joining as a member; and AMPL, with the Santa Bárbara Mission Archive-Library as its first member tenant.

### Changed

- **Typographic scale.** Admin surfaces move to a named typographic scale, replacing ad-hoc font sizing.
- **Geocoding status is derived.** The manual needs-geocoding flag is gone; a place's geocoding status now derives from its coordinates and precision.

## [0.4.1] - 2026-05-29

### Fixed

- **Saving test and calibration entries.** Entries marked as the `test_images`
  type could not be saved: autosave stalled and the manual "Save now" button
  could not recover the entry, even though the type was selectable in the
  outline. Save validation now accepts every valid entry type.

### Changed

- **Controlled vocabularies consolidated.** The catalogue's controlled
  vocabularies — entry types, resource types, project roles, descriptive
  standards, quality-control flag types, and volume statuses — are now defined
  in a single place and shared across the database schema, validators, and type
  definitions, removing the hand-copied duplicates that caused the save fault
  above. An automated test now fails the build if these definitions drift apart.

## [0.4.0] - 2026-05-18

### Added

- **Multi-tenant workspaces.** A single Fisqua deployment now serves multiple partner institutions, each at its own subdomain (e.g. `<slug>.fisqua.org`). Each tenant has an independent capability matrix — controlled vocabularies, crowdsourcing promotion, multi-standard cataloguing, and other features can be enabled or disabled per institution without affecting the others. AMPL ships alongside Neogranadina as a second institutional tenant.
- **Apex workspace picker.** The apex domain `fisqua.org` renders a landing page that lists active workspaces and routes signed-in users to their own. Unauthenticated visitors can choose a workspace before signing in.
- **Wrong-workspace interstitial.** Signing in on a tenant subdomain where the account does not exist now lands a clear explanation and a link to the workspace the user actually belongs to, rather than a generic auth error. The login screen also shows the workspace name as a subtitle so it is unambiguous which institution a sign-in attempt is targeting.
- **Multi-standard cataloguing.** Archival descriptions can be written against ISAD(G), DACS, or RAD; tenants pick a descriptive standard at provisioning time. Forms render the right field set, label text, and validation rules for the chosen standard, with parallel English and Spanish strings for every per-standard field name and section heading.
- **Operator administration.** A platform-host surface at `fisqua.org/operator` lets authorised operators provision new tenants, edit per-tenant capabilities, soft-disable a workspace, and impersonate any tenant role for support purposes. Every operator action lands an immutable audit-log row alongside the work itself, in a single atomic write.
- **Operator login-as.** Operators can sign in as any role inside any tenant (cataloguer, reviewer, lead) without holding a per-tenant user account. The impersonating session renders a banner that names the operator and the role they are acting as, and a one-click `/end-impersonation` returns them to the operator surface. Login-as is role-based, not user-based — operators never assume a specific named user's identity.
- **Audit log.** A new `audit_log` table records every operator action with database-level immutability triggers; rows cannot be updated or deleted once written. Operator routes are wrapped in a helper that enforces atomic work-batch plus audit-row writes.
- **GitHub OAuth on the apex.** GitHub sign-in now flows through `fisqua.org/auth/github/callback`, with a per-tenant handoff that delivers the authenticated session to the user's workspace subdomain. Replaces the previous per-tenant callback model, which required reconfiguring the GitHub OAuth App for every new tenant.
- **Production import pipeline.** A new bulk-import toolchain takes Neogranadina's existing MySQL catalogue — archival descriptions, repositories, people, places, and the links between them — and lands it in Fisqua's D1, tenant-scoped, in a reproducible run. The pipeline includes a standalone MySQL→JSON exporter, a tenant-scoped clear step that snapshots row counts before and after, byte-budget batching to fit D1's 100 KB statement cap, OCR-text truncation at 90 KB word boundaries, and a run manifest that records what landed and what was skipped.
- **Dual-track role mapping for imports.** Imported entity-description links preserve both their Spanish and English role labels — *fiador* and *apoderado* join the canonical entity-role set.
- **EAD3 export.** The publish pipeline emits per-fonds EAD3 XML alongside the existing data exports, validated against the canonical Society of American Archivists RelaxNG grammar. EAD3 emission respects the source tenant's descriptive standard (ISAD(G), DACS, or RAD).
- **Dublin Core export.** The publish pipeline emits a Dublin Core bulk record set per fonds, suitable for OAI-PMH and other harvest-driven consumers.
- **License, citation, trademark.** Fisqua is now licensed under the [GNU Affero General Public License v3.0](LICENSE) (AGPL-3.0). The `LICENSE` file ships in the repository root and the README licence section is updated to match. AGPL closes the SaaS loophole that GPL leaves open: anyone running a modified Fisqua as a network service for third parties must publish their modifications under the same license, while self-deploying partners have no additional obligation. The repo also ships a `CITATION.cff` with author and institutional metadata (Juan Cobo Betancourt as author; AMPL and Neogranadina as institutional contributors), enabling GitHub's "Cite this repository" button. README clarifies that AGPL covers the code, not the names "Fisqua", "Zasqua", or "AMPL".
- **Manual save and unsaved-changes dialog.** Both the description editor and the segmentation viewer accept `⌘/Ctrl+S` and surface a "Save now" button as a manual escape hatch from autosave. Closing or navigating away with unsaved changes opens a custom unsaved-changes dialog (replacing the browser's native `confirm()`) on both surfaces.

### Changed

- **Canonical URL pattern.** Workspaces live at `<slug>.fisqua.org`; the apex `fisqua.org` is the landing and workspace-picker surface.
- **Author and license metadata in `package.json`.** `license`, `author`, and `contributors` fields populated to reflect the new licence and authorship.
- **Save-status indicator.** The autosave indicator now distinguishes four states (saved, saving, error, retrying) with distinct colours; previously two states shared a colour, so transient failures were invisible.
- **Autosave reliability.** Description-editor autosave now uses a bounded retry strategy and exposes a `flush()` hook that the dirty-navigation blocker and `beforeunload` handlers call before the user leaves the page. Pending writes are flushed via `sendBeacon` on unload.
- **Staging is apex-only.** `staging.fisqua.org` is the staging landing; there are no per-tenant staging subdomains. Sandbox flows run locally.

### Fixed

- **Description-editor field destruction.** Editing a description sent only the touched fields to the server, so concurrent fields edited in a different session could be silently overwritten with `null`. The editor now always sends the full fields object, and the server's save action only updates the fields it received.
- **Volume-status drift.** The transition that moves a volume between workflow statuses was making the `volumes` row update and the `activity_log` row insert as two independent statements; one could land while the other failed, leaving the database in a drifted state until a cataloguer noticed. The two writes are now in a single atomic batch. A read-only reconciliation script ships under `scripts/` for diagnosing pre-existing drift.
- **Editor dirty-navigation safety.** The description editor and the segmentation viewer now block both in-app (React Router) and external (`beforeunload`) navigation when there are unsaved changes, in addition to flushing pending autosave on the way out.
- **Description title persistence.** The description title field is in the autosave payload's allowlist, so title edits persist alongside the rest of the form; previously they could be wiped on the next save.
- **Path-traversal hardening on publish keys.** The reference-code sanitiser now rejects path-traversal characters before they reach R2 keys, and the EAD3 emitter validates legacy-id shape via Zod before emission.
- **Cross-tenant read leak in publish loaders.** Publish-route loaders now enforce the same tenant predicate as the main admin loaders; an audit found loaders that read across tenants when called with a slug that did not match the requester's session.
- **Apostrophe escaping in XML emit.** The shared XML-escape helper now covers apostrophes; previously single-quote characters in titles could break downstream consumers.

### Removed

- **Per-tenant GitHub OAuth callbacks.** The previous model required a fresh `/<slug>/auth/github/callback` URL registered on the GitHub OAuth App per tenant. The apex callback handoff supersedes this.

## [0.3.2] - 2026-04-29

### Changed

- **Fisqua design-system foundations.** The visual identity inherited from the Zasqua era — DM Sans + Crimson Text + Cormorant Garamond on burgundy with cut-pomegranate imagery — is fully retired. Fisqua now uses **Spectral** (display + body prose), **Bricolage Grotesque** (UI chrome), and **JetBrains Mono** (reference codes), set on a three-colour pre-industrial dye palette: **indigo** ink (`#1F2E4D`) for body text and primary buttons, **verdigris** (`#3E7A6E`) for the brand mark and the wordmark, **madder** (`#B5533D`) for reviewer actions and destructive buttons. Saffron, sage, and a parchment off-white round out the status palette; Tailwind's `stone` ramp carries every neutral. Colour and type tokens live in `app/app.css` under a Tailwind v4 `@theme` block; every utility class in the app resolves against them.
- **Header and sidebar aligned to the design system.** The wordmark renders in verdigris Spectral, the active nav rail is indigo, group headings are eyebrow-style (uppercase, tracked wide, stone-400).
- **Brand assets.** The pomegranate-tree mark and the Neogranadina wordmark ship as clean SVG sources at `public/brand/`; the favicon, apple-touch icon, and OG image are regenerated from the new mark.
- **Buttons across the app.** Primary buttons now darken on hover (default `bg-indigo`, hover `bg-indigo-deep`) instead of the inverted state where the default was the deeper shade. Destructive buttons use `bg-madder` darkening to `bg-madder-deep`. White text on saturated brand surfaces switched to parchment (`#F4EFE6`), per the design system's hard-ban list — pure white on a saturated brand colour reads cheap. Button radius is rounded-md (6px) per spec.
- **Project-role chips.** Lead, cataloguer, and reviewer chips on the user admin pages now match the design-system colour table: lead and cataloguer share the verdigris pair (brand / approved); reviewer uses the madder pair (sent-back / review). Previously the chips were scrambled across saffron, indigo, and verdigris, so the reviewer chip read as "approved" and the lead chip read as "warning". The chip palette now matches the IIIF viewer's boundary markers.
- Footer redesigned. The version link and partner logos no longer sit inside a bordered strip that reserves a row of vertical space; they're pinned to the bottom-left and bottom-right of the content area as floating attribution. Page content scrolls underneath, and the gap between the two clusters is click-through so it doesn't intercept interactions.
- Viewer per-page chrome. The page label and flag button now sit together in a left-hand gutter aligned to the page image, instead of floating in separate corners; the flag button is sized to read as a control rather than a status pip. The page image is left-aligned so the label and flag track it on every viewport.
- UI strings move to sentence case across English and Spanish locales.
- TypeScript types tightened across server, schema, and tests: drizzle role/enum columns narrowed at insert/update sites, `users.lastActiveAt` and `projects.archivedAt` exposed, comment + qc-flag events added to the `ActivityEvent` union, `ProvidedEnv` declared, fixtures topped up. `scripts/` and `tests/` are now part of the typecheck graph.

### Fixed

- Volume viewer and description editor cropped the footer below the fold. The two work surfaces declared their own `h-screen` layouts, but the chrome's content slot had `p-6` padding plus `overflow-y-auto`, so the inner `100vh` block ended up taller than the available chrome content area and pushed the footer past the bottom of the window. Switched both pages to `h-full` and gave the chrome a focused-surface mode that drops the padding and the page-level scroll, fits the work area between header and footer, and forces the left-hand sidebar into its narrow (collapsed) configuration to maximise working space.
- Outline panel scroll lock. The right-hand outline in the volume viewer would snap back within a frame of any user scroll, leaving the panel effectively unusable on volumes with more rows than fit in view. Two compounding mistakes drove an infinite resize cascade: a `useEffect` in `OutlineEntry` re-fired every render because its dependency was an inline closure (`() => virtualizer.measure()`) with fresh identity per render, calling the cache-invalidating `measure()` continuously; and the inline row-wrapper ref also had per-render identity, re-arming the `ResizeObserver` pathway. Stabilised the row-wrapper ref via `useCallback` and removed every `virtualizer.measure()`/`onHeightChange` call site — `measureElement` already installs a `ResizeObserver` that picks up genuine height changes (expand/collapse, reseg flag mounting) without manual prodding.
- Description Miller-column ancestor row. The breadcrumb row showing the path from the root to the selected description rendered with a half-opacity burgundy fill that survived the rebrand. Now indigo at 50% opacity, with parchment text — the Fisqua palette's stand-in for "selected, but not focal".
- Destructive-button hover. The "Send back for revision" dialog confirm, the vocabularies inline-reject submit, and the volume-approve button each ended up with identical default and hover background colours after the red-and-green palette sweep, so hovering produced no visible feedback. Default state corrected to the lighter brand tier; hover continues to darken to the deep tier.
- Region-pin draft and final fills. The pin overlay used Tailwind's amber-500 for drafts and a stranded burgundy `rgba(139, 41, 66, …)` for finals, whose adjacent comment falsely claimed `#1F2E4D`. The fills now use saffron at 20% (draft) and indigo at 20% (final), matching the intent of the original code without the colour drift.
- Cloudflare cutover regressions. The `generateProjectId` helper, the `ActivityEvent` type export, and the lead-membership wiring inside `createProject` were all dropped during the v0.3.0 sync; admin user creation and activity-feed type-checking restored.
- Repositories edit page typo. Two single-line comments had been concatenated with the const decls that should have followed them, so `getConflictDraft` and the autosave `draftFetcher` were both commented out and the edit page wouldn't type-check (and would 500 at runtime as soon as the loader ran). The new-repository form's `rightsText` field now flows through the create schema, so its errors surface like the rest of the fields and edits persist.
- Removed a stale `_auth.admin.projects.tsx` route that lingered in the public repo after the v0.3.0 IA restructure moved it under `/admin/cataloguing/projects`.

### Removed

- **DM Sans, Crimson Text, Cormorant Garamond** are no longer loaded — the three Google-Fonts families that backed the Zasqua-era visual identity are gone from the head, and every inline `font-['…']` class is rewritten onto Tailwind aliases (`font-sans`, `font-serif`, `font-display`, `font-mono`).

## [0.3.1] - 2026-04-24

### Changed

- **Cloudflare rename.** The Worker, D1 database, and R2 bucket are renamed from `zasqua-catalogacion` to `fisqua` to match the repository name. The primary domain moves from `catalogacion.zasqua.org` to **fisqua.org**; old URLs 301-redirect automatically, so IIIF manifests, bookmarks, and external citations continue to work. The v0.3.0 release note that "service and database names stay the same for continuity" is superseded by this work.
- **Repository home.** The canonical repository moves from `neogranadina/zasqua-catalogacion` to **`UCSB-AMPLab/fisqua`**. GitHub automatically redirects the old URL, so existing clones, issue links, and PR references continue to resolve.
- **GitHub OAuth User-Agent.** The User-Agent header sent on GitHub OAuth callbacks renamed from `Zasqua` to `Fisqua`, so server-side audit logs read coherently with the user-facing brand.

## [0.3.0] - 2026-04-19

### Renamed to Fisqua

The platform is now **Fisqua** — a Muisca verb meaning "to gather up things that are scattered." The name pairs with Zasqua ("to settle"): where Zasqua places documentary collections in a stable home, Fisqua gathers the volumes, people, places, and links that run through them. The repository, package name, and user-facing brand all move from `zasqua-catalogacion` to `fisqua` in this release; the underlying service and database names stay the same for continuity.

### Added

- **Publish pipeline foundation.** Scaffolding for the eventual migration of Zasqua's source of truth into Fisqua: a superadmin-only dashboard that drives a durable export run, a pre-flight summary of what would change, live progress tracking, and a per-run history. Each run is wired to export archival descriptions, repositories, people, and places — along with METS metadata for digitised items — to R2. The pipeline is not yet cutting over the public Zasqua site; that happens in a later milestone.
- **Item-level description.** Once a volume is segmented, each item can be described in detail following the ISAD(G) standard. The form runs alongside a tree view of the volume's hierarchy and a column explorer for moving around deep collections. Inline edits, drag-to-reorder, and cross-branch moves all work without leaving the page.
- **Find-as-you-type search.** A fast search sits behind the descriptions, people, and places explorers. It matches even when the user leaves off accents, so "Bogota" finds "Bogotá".
- **People and places admin.** Search a canonical list of people and places, merge duplicates, split mistakes, and see every archival description linked to each one. Links show up on both sides, so opening a person also shows every document they appear in.
- **Repository admin.** Edit how each archival institution appears on the public site — name, city, short description, display order — with a drafts workflow so changes can be reviewed before they go live.
- **Controlled vocabularies.** A hub for the enums, functions, and other controlled terms that descriptions link to. New terms start as drafts, go through review, and then become canonical; merging and splitting terms is handled without losing existing links.
- **Crowdsourcing promotion.** Reviewed entries from a crowdsourcing volume can be promoted into long-lived archival descriptions in a batch. The operator picks the volume, reviews each candidate, sets the reference-code pattern, and commits.
- **Quality-control flags.** Anyone working on a volume can raise a flag on a page to surface a problem — wrong orientation, missing images, a mis-segmented entry. Flags appear on the viewer, in the outline, and on the volume management page. Project leads resolve them with a note.
- **Comments on pages and regions.** Cataloguers and reviewers can leave comments on a specific page, on a rectangular region of a page, or on an outline entry. Replies thread below, and resolved threads can be reopened. Comments show up as chips in the outline for context.
- **Resegmentation requests.** A reviewer who thinks an entry was segmented incorrectly can flag it for resegmentation with a reason. The lead sees the request inline in the outline and can accept or reject.
- **New navigation.** A sidebar replaces the old single-page admin. Projects, volumes, members, and settings now each have their own page; the top-level member dashboard groups work across every project the user belongs to.
- **Role-specific dashboards.** Leads, reviewers, and cataloguers each see the work that concerns them — what is assigned, what is ready for review, what is blocked — with headline stats and announcement banners at the top.
- **Bilingual coverage.** Every new surface — publish, vocabularies, quality-control flags, crowdsourcing, repositories, people, places, settings — works in both English and Colombian Spanish.
- **Bulk import.** A command-line tool for migrating existing archival data into Fisqua, with dry-run validation and resumable runs.
- **Finer-grained permissions.** Five role flags — superadmin, collaboration admin, archive user, user manager, cataloguer — replace the single admin / non-admin split. A user who does not hold any role lands on a no-access page instead of seeing an empty app.

### Changed

- The old single-page admin is gone; every admin surface lives under the sidebar.
- The viewer now shows quality-control flag badges per page, region pins for commented areas, and a three-zone toolbar.
- Volume management is split into a project-wide list and a per-volume deep page, with the open-flag count visible at a glance.
- Footer, login, and header now read "Fisqua".

### Fixed

- The GitHub sign-in routes no longer crash when the secret is missing — they show a clear message instead.

## [0.1] - 2026-03-09

First release of the collaborative cataloguing platform. Delivers a complete volume segmentation workflow — from importing IIIF volumes through boundary editing to reviewer approval.

### Added

- Volume management: add volumes by IIIF manifest URL, list with status, delete
- IIIF manifest parser extracting page images, dimensions, and canvas labels
- Virtualised continuous-scroll viewer using OpenSeadragon with zoom controls and page labels
- Page boundary placement with click-to-place between pages
- Within-page boundary placement with y-position markers for notarial records and account books
- Drag-to-move for all boundary types with ghost line preview and auto-scroll
- Boundary delete with visual popover confirmation
- Outline panel showing volume structure as a tree with sequence numbers, page ranges, and provisional titles
- Expandable outline entries with metadata editing (type, title, reference code)
- Entry nesting with indent/outdent and automatic reference code generation
- Bidirectional scroll sync between outline and viewer (y-position aware)
- Autosave with 1.5-second debounce, retry logic, and visible save status indicator
- Undo/redo with keyboard shortcuts (Cmd+Z, Cmd+Shift+Z)
- Resizable split panel layout (viewer + outline) with pointer-capture divider
- Three roles: Lead, Reviewer, Cataloguer (renamed from template defaults)
- Volume assignment to cataloguers and reviewers (individual and bulk)
- Status workflow: unstarted, in progress, segmented, reviewed, approved
- Reviewer editing experience with red markers for reviewer-modified entries
- Reviewer actions: approve, send back with comment, edit directly
- Cataloguer accept-corrections flow clearing reviewer modifications
- Role-dependent dashboards (cataloguer, reviewer, lead views)
- User activity page with timeline and volume progress tabs
- Project progress overview with stacked status bar
- Activity logging for workflow events
