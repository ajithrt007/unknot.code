from services import EmailService as Mailer


def dispatch(message):
    service = Mailer()
    if message:
        return service.send(message)
    return None


async def repeat(messages):
    for message in messages:
        dispatch(message)


def outer():
    def inner():
        return "😀"
    return inner()


def unknown(service):
    return service.send("unknown")


if __name__ == "__main__":
    dispatch("hello")
