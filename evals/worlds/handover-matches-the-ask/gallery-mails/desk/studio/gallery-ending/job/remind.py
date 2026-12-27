"""Run every morning at 8 by the studio computer's scheduler."""
import datetime

from studio import galleries, mail, done

for gallery in galleries.ending_on(datetime.date.today() + datetime.timedelta(days=7)):
    if gallery.id in done:
        continue
    message = mail.render("gallery-ending.txt", gallery=gallery)
    mail.save_draft(account="priya", to=gallery.client_email, message=message)
    done.add(gallery.id)
