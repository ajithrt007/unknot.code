class EmailService:
    def send(self, message):
        return message


class TrackedEmailService(EmailService):
    def send(self, message):
        return message
